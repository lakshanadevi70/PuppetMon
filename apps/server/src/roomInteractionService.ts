import { randomUUID } from "node:crypto";
import type { ActionRegistry, ApprovedAction } from "./actionRegistry.ts";
import {
  DEFAULT_ACTION_RATE_LIMIT_MAX,
  DEFAULT_ACTION_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_MAX_CHAT_MESSAGE_LENGTH,
  DEFAULT_MAX_POLL_OPTION_LENGTH,
  DEFAULT_MAX_POLL_QUESTION_LENGTH,
} from "./config.ts";
import type { RedisClient } from "./redis.ts";
import {
  RoomService,
  RoomServiceError,
  RoomValidationError,
} from "./roomService.ts";

export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 6;

const ACTION_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const ALLOWED_ACTION_REQUEST_KEYS = new Set([
  "type",
  "code",
  "roomCode",
  "userId",
  "actionId",
]);

const FORBIDDEN_ACTION_PAYLOAD_KEYS = new Set([
  "script",
  "eval",
  "exec",
  "command",
  "js",
  "wasm",
  "clientCode",
  "sourceCode",
  "rawCode",
  "operation",
  "operations",
  "address",
  "memoryAddress",
  "memAddress",
  "memory",
  "guard",
  "bytes",
  "patch",
  "delta",
  "value",
  "mappings",
  "payload",
  "arbitrary",
]);

/**
 * Atomic Redis Lua script enforcing action cooldown and per-user rate limit
 * in a single step:
 * - KEYS[1]: cooldown key (per room + action)
 * - KEYS[2]: per-user rate-limit key (per room + user)
 * - ARGV[1]: cooldown duration in ms
 * - ARGV[2]: max requests per user in window
 * - ARGV[3]: rate-limit window in ms
 *
 * A cooldown hit returns early without consuming per-user rate-limit quota,
 * and a rate-limit hit returns early without starting the action cooldown.
 */
export const ACTION_GUARD_LUA = `
local cooldownKey = KEYS[1]
local rateKey = KEYS[2]
local cooldownMs = tonumber(ARGV[1])
local rateLimitMax = tonumber(ARGV[2])
local rateLimitWindowMs = tonumber(ARGV[3])

local cooldownPttl = redis.call("PTTL", cooldownKey)
if cooldownPttl and cooldownPttl > 0 then
  return { "COOLDOWN", tostring(cooldownPttl) }
end

local currentCount = tonumber(redis.call("GET", rateKey) or "0")
if currentCount >= rateLimitMax then
  local ratePttl = redis.call("PTTL", rateKey)
  if not ratePttl or ratePttl < 0 then
    ratePttl = rateLimitWindowMs
  end
  return { "RATE_LIMITED", tostring(ratePttl) }
end

local nextCount = redis.call("INCR", rateKey)
if nextCount == 1 then
  redis.call("PEXPIRE", rateKey, rateLimitWindowMs)
end

if cooldownMs > 0 then
  redis.call("SET", cooldownKey, "1", "PX", cooldownMs)
end

local remaining = rateLimitMax - nextCount
if remaining < 0 then
  remaining = 0
end

return { "OK", tostring(remaining), tostring(cooldownMs) }
`;

export interface ChatMessage {
  id: string;
  code: string;
  userId: string;
  text: string;
  createdAt: string;
}

export interface PollOptionState {
  index: number;
  text: string;
  votes: number;
}

export interface PollState {
  id: string;
  code: string;
  createdBy: string;
  question: string;
  options: PollOptionState[];
  totalVotes: number;
  createdAt: string;
}

export interface PollVoteResult {
  poll: PollState;
  vote: {
    pollId: string;
    userId: string;
    optionIndex: number;
  };
}

export interface AcceptedCrowdAction {
  requestId: string;
  code: string;
  userId: string;
  action: ApprovedAction;
  cooldownMs: number;
  rateLimit: {
    limit: number;
    remaining: number;
    windowSeconds: number;
  };
  createdAt: string;
}

export class PayloadTooLargeError extends RoomServiceError {
  constructor(message: string) {
    super(message, 413, "PAYLOAD_TOO_LARGE");
  }
}

export class PollNotFoundError extends RoomServiceError {
  constructor(pollId: string) {
    super(`Poll "${pollId}" does not exist or has expired`, 404, "POLL_NOT_FOUND");
  }
}

export class DuplicateVoteError extends RoomServiceError {
  constructor(pollId: string, userId: string) {
    super(
      `User "${userId}" has already voted in poll "${pollId}"`,
      409,
      "ALREADY_VOTED",
    );
  }
}

export class UnknownActionError extends RoomServiceError {
  constructor(actionId: string) {
    super(
      `Action "${actionId}" is not in the server's approved action registry`,
      400,
      "UNKNOWN_ACTION",
    );
  }
}

export class ForbiddenActionPayloadError extends RoomServiceError {
  constructor(message: string) {
    super(message, 400, "FORBIDDEN_ACTION_PAYLOAD");
  }
}

export class ActionThrottleError extends RoomServiceError {
  readonly retryAfterMs: number;

  constructor(message: string, code: "ACTION_ON_COOLDOWN" | "RATE_LIMITED", retryAfterMs: number) {
    super(message, 429, code);
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RoomInteractionOptions {
  roomTtlSeconds: number;
  maxChatMessageLength?: number;
  maxPollQuestionLength?: number;
  maxPollOptionLength?: number;
  actionRateLimitMax?: number;
  actionRateLimitWindowSeconds?: number;
}

function pollKey(code: string, pollId: string): string {
  return `room:${code}:poll:${pollId}`;
}

function pollVotesKey(code: string, pollId: string): string {
  return `room:${code}:poll:${pollId}:votes`;
}

function actionCooldownKey(code: string, actionId: string): string {
  return `room:${code}:cooldown:${actionId}`;
}

function actionRateLimitKey(code: string, userId: string): string {
  return `room:${code}:ratelimit:${userId}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Handles validated room chat, polls, and atomically protected crowd actions. */
export class RoomInteractionService {
  private readonly redis: RedisClient;
  private readonly roomService: RoomService;
  private readonly actionRegistry: ActionRegistry;
  private readonly roomTtlSeconds: number;
  private readonly maxChatMessageLength: number;
  private readonly maxPollQuestionLength: number;
  private readonly maxPollOptionLength: number;
  private readonly actionRateLimitMax: number;
  private readonly actionRateLimitWindowSeconds: number;

  constructor(
    redis: RedisClient,
    roomService: RoomService,
    actionRegistry: ActionRegistry,
    options: RoomInteractionOptions,
  ) {
    this.redis = redis;
    this.roomService = roomService;
    this.actionRegistry = actionRegistry;
    this.roomTtlSeconds = options.roomTtlSeconds;
    this.maxChatMessageLength =
      options.maxChatMessageLength ?? DEFAULT_MAX_CHAT_MESSAGE_LENGTH;
    this.maxPollQuestionLength =
      options.maxPollQuestionLength ?? DEFAULT_MAX_POLL_QUESTION_LENGTH;
    this.maxPollOptionLength =
      options.maxPollOptionLength ?? DEFAULT_MAX_POLL_OPTION_LENGTH;
    this.actionRateLimitMax =
      options.actionRateLimitMax ?? DEFAULT_ACTION_RATE_LIMIT_MAX;
    this.actionRateLimitWindowSeconds =
      options.actionRateLimitWindowSeconds ??
      DEFAULT_ACTION_RATE_LIMIT_WINDOW_SECONDS;
  }

  /** Validates membership and message length before accepting a room chat message. */
  async sendChat(
    rawCode: string,
    rawUserId: string,
    rawMessage: unknown,
  ): Promise<ChatMessage> {
    const { code, userId } = await this.roomService.assertMember(
      rawCode,
      rawUserId,
    );

    if (typeof rawMessage !== "string") {
      throw new RoomValidationError("Chat message must be a non-empty string");
    }
    const text = rawMessage.trim();
    if (!text) {
      throw new RoomValidationError("Chat message must not be empty");
    }
    if (text.length > this.maxChatMessageLength) {
      throw new PayloadTooLargeError(
        `Chat message must be at most ${this.maxChatMessageLength} characters`,
      );
    }

    return {
      id: randomUUID(),
      code,
      userId,
      text,
      createdAt: new Date().toISOString(),
    };
  }

  /** Validates membership, question, and options, then persists a room poll in Redis. */
  async createPoll(
    rawCode: string,
    rawUserId: string,
    rawQuestion: unknown,
    rawOptions: unknown,
  ): Promise<PollState> {
    const { code, userId } = await this.roomService.assertMember(
      rawCode,
      rawUserId,
    );

    if (typeof rawQuestion !== "string") {
      throw new RoomValidationError("Poll question must be a non-empty string");
    }
    const question = rawQuestion.trim();
    if (!question) {
      throw new RoomValidationError("Poll question must not be empty");
    }
    if (question.length > this.maxPollQuestionLength) {
      throw new PayloadTooLargeError(
        `Poll question must be at most ${this.maxPollQuestionLength} characters`,
      );
    }

    if (!Array.isArray(rawOptions)) {
      throw new RoomValidationError("Poll options must be an array of strings");
    }
    if (
      rawOptions.length < MIN_POLL_OPTIONS ||
      rawOptions.length > MAX_POLL_OPTIONS
    ) {
      throw new RoomValidationError(
        `Poll must have between ${MIN_POLL_OPTIONS} and ${MAX_POLL_OPTIONS} options`,
      );
    }

    const seen = new Set<string>();
    const options: string[] = [];
    for (const rawOption of rawOptions) {
      if (typeof rawOption !== "string") {
        throw new RoomValidationError("Each poll option must be a string");
      }
      const option = rawOption.trim();
      if (!option) {
        throw new RoomValidationError("Poll options must not be empty");
      }
      if (option.length > this.maxPollOptionLength) {
        throw new PayloadTooLargeError(
          `Each poll option must be at most ${this.maxPollOptionLength} characters`,
        );
      }
      const normalized = option.toLowerCase();
      if (seen.has(normalized)) {
        throw new RoomValidationError(
          `Duplicate poll option "${option}" is not allowed`,
        );
      }
      seen.add(normalized);
      options.push(option);
    }

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const key = pollKey(code, id);

    await this.redis.hSet(key, {
      id,
      code,
      createdBy: userId,
      question,
      options: JSON.stringify(options),
      createdAt,
    });
    await this.redis.expire(key, this.roomTtlSeconds);

    return {
      id,
      code,
      createdBy: userId,
      question,
      options: options.map((text, index) => ({ index, text, votes: 0 })),
      totalVotes: 0,
      createdAt,
    };
  }

  /** Atomically records a single vote per room member in Redis and returns updated tallies. */
  async votePoll(
    rawCode: string,
    rawUserId: string,
    rawPollId: unknown,
    rawOptionIndex: unknown,
  ): Promise<PollVoteResult> {
    const { code, userId } = await this.roomService.assertMember(
      rawCode,
      rawUserId,
    );

    if (typeof rawPollId !== "string" || rawPollId.trim() === "") {
      throw new RoomValidationError("pollId must be a non-empty string");
    }
    const pollId = rawPollId.trim();

    if (
      typeof rawOptionIndex !== "number" ||
      !Number.isInteger(rawOptionIndex) ||
      rawOptionIndex < 0
    ) {
      throw new RoomValidationError(
        "optionIndex must be a non-negative integer",
      );
    }

    const pollHash = await this.redis.hGetAll(pollKey(code, pollId));
    if (Object.keys(pollHash).length === 0 || !pollHash.options) {
      throw new PollNotFoundError(pollId);
    }

    const optionTexts = JSON.parse(pollHash.options) as string[];
    if (rawOptionIndex >= optionTexts.length) {
      throw new RoomValidationError(
        `optionIndex ${rawOptionIndex} is out of range for poll "${pollId}"`,
      );
    }

    const votesKey = pollVotesKey(code, pollId);
    const inserted = await this.redis.hSetNX(
      votesKey,
      userId,
      String(rawOptionIndex),
    );
    if (inserted === 0 || inserted === false) {
      throw new DuplicateVoteError(pollId, userId);
    }

    await this.redis.expire(votesKey, this.roomTtlSeconds);
    const allVotes = await this.redis.hGetAll(votesKey);

    const counts = Array.from({ length: optionTexts.length }, () => 0);
    let totalVotes = 0;
    for (const voteVal of Object.values(allVotes)) {
      const idx = Number(voteVal);
      if (Number.isInteger(idx) && idx >= 0 && idx < counts.length) {
        counts[idx] += 1;
        totalVotes += 1;
      }
    }

    return {
      poll: {
        id: pollHash.id,
        code: pollHash.code,
        createdBy: pollHash.createdBy,
        question: pollHash.question,
        options: optionTexts.map((text, index) => ({
          index,
          text,
          votes: counts[index],
        })),
        totalVotes,
        createdAt: pollHash.createdAt,
      },
      vote: {
        pollId,
        userId,
        optionIndex: rawOptionIndex,
      },
    };
  }

  /**
   * Validates an action request strictly against the server's approved registry,
   * verifies live room membership, and atomically enforces cooldowns and
   * per-user rate limits in Redis.
   */
  async requestAction(
    rawCode: string,
    rawUserId: string,
    rawPayload: unknown,
  ): Promise<AcceptedCrowdAction> {
    if (!isPlainRecord(rawPayload)) {
      throw new RoomValidationError("action:request payload must be an object");
    }

    if ("roomCode" in rawPayload && "code" in rawPayload) {
      throw new ForbiddenActionPayloadError(
        'Client-supplied "code" is not permitted in action:request payloads',
      );
    }

    for (const key of Object.keys(rawPayload)) {
      if (FORBIDDEN_ACTION_PAYLOAD_KEYS.has(key)) {
        throw new ForbiddenActionPayloadError(
          `Client-supplied field "${key}" is forbidden; only approved actionId values are accepted`,
        );
      }
      if (!ALLOWED_ACTION_REQUEST_KEYS.has(key)) {
        throw new RoomValidationError(
          `Unexpected field "${key}" in action:request payload`,
        );
      }
    }

    const rawActionId = rawPayload.actionId;
    if (typeof rawActionId !== "string" || rawActionId.trim() === "") {
      throw new RoomValidationError("actionId must be a non-empty string");
    }
    const actionId = rawActionId.trim();
    if (!ACTION_ID_REGEX.test(actionId)) {
      throw new ForbiddenActionPayloadError(
        "actionId must be a simple allowlisted identifier without code, addresses, or expressions",
      );
    }

    const { code, userId } = await this.roomService.assertMember(
      rawCode,
      rawUserId,
    );

    const action = this.actionRegistry.get(actionId);
    if (!action) {
      throw new UnknownActionError(actionId);
    }

    const cooldownMs = Math.max(0, Math.round(action.cooldownSeconds * 1000));
    const windowMs = this.actionRateLimitWindowSeconds * 1000;

    const rawResult = (await this.redis.eval(ACTION_GUARD_LUA, {
      keys: [
        actionCooldownKey(code, action.id),
        actionRateLimitKey(code, userId),
      ],
      arguments: [
        String(cooldownMs),
        String(this.actionRateLimitMax),
        String(windowMs),
      ],
    })) as string[];

    const status = rawResult[0];
    if (status === "COOLDOWN") {
      const retryAfterMs = Math.max(1, Number(rawResult[1] ?? cooldownMs));
      throw new ActionThrottleError(
        `Action "${action.id}" is on cooldown; retry in ${retryAfterMs}ms`,
        "ACTION_ON_COOLDOWN",
        retryAfterMs,
      );
    }

    if (status === "RATE_LIMITED") {
      const retryAfterMs = Math.max(1, Number(rawResult[1] ?? windowMs));
      throw new ActionThrottleError(
        `Rate limit exceeded for user "${userId}"; retry in ${retryAfterMs}ms`,
        "RATE_LIMITED",
        retryAfterMs,
      );
    }

    const remaining = Math.max(0, Number(rawResult[1] ?? 0));

    return {
      requestId: randomUUID(),
      code,
      userId,
      action,
      cooldownMs,
      rateLimit: {
        limit: this.actionRateLimitMax,
        remaining,
        windowSeconds: this.actionRateLimitWindowSeconds,
      },
      createdAt: new Date().toISOString(),
    };
  }
}
