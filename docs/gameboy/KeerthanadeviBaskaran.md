\# Game Boy Architecture and SameBoy Internals



\*\*Contributor:\*\* Keerthanadevi Baskaran  

\*\*Repository:\*\* PuppetMon  

\*\*Emulator:\*\* SameBoy v1.0.5  

\*\*Pinned commit:\*\* `ea667ad79aa28409f034b1fd6da7304e1844750d`



\## 1. Introduction



The Game Boy is an 8-bit handheld gaming system built around the SM83 CPU, memory-mapped hardware registers, a pixel processing unit (PPU), an audio processing unit (APU), and a joypad interface.



PuppetMon integrates the SameBoy emulator through its WebAssembly wrapper. This document explains how the major hardware components are represented and coordinated in the pinned SameBoy source code.



\## 2. System Bus and Memory Map



The Game Boy uses a 16-bit address space, allowing the CPU to address locations from `0x0000` to `0xFFFF`. Different address ranges are mapped to cartridge storage, internal memory, video memory, hardware registers, and interrupt controls.



\### 2.1 Memory regions



| Address range | Purpose |

|---|---|

| `0x0000–0x3FFF` | Fixed cartridge ROM bank |

| `0x4000–0x7FFF` | Switchable cartridge ROM bank |

| `0x8000–0x9FFF` | Video RAM (VRAM) |

| `0xA000–0xBFFF` | Cartridge RAM / external memory |

| `0xC000–0xCFFF` | Work RAM (WRAM) |

| `0xD000–0xDFFF` | Banked WRAM |

| `0xE000–0xFDFF` | Echo region |

| `0xFE00–0xFE9F` | Object Attribute Memory (OAM) |

| `0xFEA0–0xFEFF` | Unusable memory region |

| `0xFF00–0xFF7F` | Hardware I/O registers |

| `0xFF80–0xFFFE` | High RAM (HRAM) |

| `0xFFFF` | Interrupt Enable register (IE) |



The `0xF000–0xFFFF` range is handled through high-memory access logic, which distinguishes OAM, I/O, HRAM, and IE behavior.



\### 2.2 Memory access implementation



SameBoy implements memory access through two dispatch tables in `packages/sameboy/Core/memory.c`:



\- `read\_map\[]` selects the read handler.

\- `write\_map\[]` selects the write handler.



`GB\_read\_memory()` and `GB\_write\_memory()` use the address's upper bits to select the appropriate handler. This avoids treating the entire address space as ordinary RAM.



Memory operations also account for emulator-specific behavior such as watchpoints, callbacks, DMA restrictions, and data-bus state.



The public declarations are available in `packages/sameboy/Core/memory.h`.



\### 2.3 Cartridge bank controllers



Cartridges can contain more ROM and RAM than can be directly addressed in a single fixed memory window. Memory Bank Controllers (MBCs) select which banks are visible.



\*\*MBC1\*\*



\- Combines low and high ROM-bank selection bits.

\- Supports banking modes that affect ROM and RAM mappings.

\- Avoids selecting a prohibited zero-valued switchable ROM bank by remapping it.



\*\*MBC3\*\*



\- Uses a ROM-bank register and a RAM-bank selection register.

\- Supports different ROM-bank masks depending on cartridge type.

\- Remaps a selected ROM bank of zero to bank one.



\*\*MBC5\*\*



\- Combines low and high ROM-bank register values to select a ROM bank.

\- Uses a separate RAM-bank selection value.



These mappings are updated by `GB\_update\_mbc\_mappings()` in `packages/sameboy/Core/mbc.c`.



\## 3. SM83 CPU Architecture



The Game Boy CPU is based on the Sharp SM83 instruction architecture. SameBoy represents its CPU state in `packages/sameboy/Core/gb.h` and executes instructions in `packages/sameboy/Core/sm83\_cpu.c`.



\### 3.1 Registers



The CPU contains six 16-bit register pairs:



| Register | Function |

|---|---|

| AF | Accumulator A and flag register F |

| BC | General-purpose register pair |

| DE | General-purpose register pair |

| HL | General-purpose register pair |

| SP | Stack Pointer |

| PC | Program Counter |



The AF register contains the accumulator and CPU flags. The lower flag bits are handled with the hardware's flag-register constraints.



The CPU also tracks internal state such as interrupt master enable, halted and stopped states, delayed interrupt enabling, and the HALT bug.



\### 3.2 Interrupt handling



Interrupt handling involves three important pieces of state:



\- \*\*IE (`0xFFFF`):\*\* Enables individual interrupt sources.

\- \*\*IF (`0xFF0F`):\*\* Records pending interrupt requests.

\- \*\*IME:\*\* Controls whether the CPU globally accepts interrupts.



The CPU determines pending enabled interrupts using the logical intersection of IE and IF, restricted to the supported interrupt bits.



The instruction behavior includes:



\- `DI`: Disables IME immediately.

\- `EI`: Schedules IME enabling through delayed state.

\- `RETI`: Returns from an interrupt and enables IME.



SameBoy also models HALT behavior, including the HALT bug when a pending interrupt exists while IME is disabled.



\### 3.3 CPU timing



CPU instruction execution is coordinated with the emulator timing system.



SameBoy uses cycle accounting and calls `GB\_advance\_cycles()` to advance hardware components. Memory-cycle helpers such as `cycle\_read()` process pending cycles before performing memory access.



A machine cycle (M-cycle) consists of four T-cycles. The CPU's cycle accounting is coordinated with timers, display updates, audio processing, and other hardware. CGB double-speed operation is also represented in the timing state.



Relevant implementation:

\- `packages/sameboy/Core/sm83\_cpu.c`

\- `packages/sameboy/Core/timing.c`

\- `packages/sameboy/Core/timing.h`



\## 4. Picture Processing Unit (PPU)



The PPU generates the Game Boy's display by processing background, window, and object data.



SameBoy implements its display pipeline in `packages/sameboy/Core/display.c`.



\### 4.1 Scanline and display modes



A visible scanline is processed through several display modes:



| Mode | Function |

|---|---|

| Mode 2 | OAM search |

| Mode 3 | Pixel transfer and rendering |

| Mode 0 | Horizontal blanking (HBlank) |

| Mode 1 | Vertical blanking (VBlank) |



The source describes nominal timing values of 80 cycles for Mode 2, 172 cycles for Mode 3, and 204 cycles for Mode 0. Actual Mode 3 duration can vary with rendering conditions.



The display state machine is implemented by `GB\_display\_run()`. VBlank handling is performed through `GB\_display\_vblank()`.



\### 4.2 Background, window, and sprites



The PPU processes tile-based background and window data and object attributes stored in OAM.



The rendering pipeline combines background pixels and object pixels while considering priority and palette information.



OAM search examines object entries and identifies visible objects for the scanline. The renderer then overlays object pixels on the background FIFO while applying priority rules.



\### 4.3 Pixel FIFO



SameBoy uses FIFO structures to manage pixel output.



The implementation includes:

\- `fifo\_push\_bg\_row()` to add background pixel data.

\- `fifo\_overlay\_object\_row()` to combine object pixels.

\- `fifo\_pop()` to retrieve pixels for output.

\- `render\_pixel\_if\_possible()` to apply pixel selection, priority, and palette processing.



The FIFO structures are defined in `packages/sameboy/Core/display.h`. The FIFO item stores pixel and priority information.



The final output is written to the framebuffer or passed through the configured pixel-output callback.



\## 5. Audio Processing Unit (APU)



The APU produces sound using four independent audio channels. SameBoy defines these channels in `packages/sameboy/Core/apu.h` through `GB\_channel\_t`.



\### 5.1 Four audio channels



| Channel | Type | Purpose |

|---|---|---|

| Channel 1 | Square wave with sweep | Pulse sound with frequency sweep |

| Channel 2 | Square wave | Pulse sound without channel 1's sweep |

| Channel 3 | Wave | Plays programmable waveform samples from Wave RAM |

| Channel 4 | Noise | Generates noise using a linear feedback shift register (LFSR) |



The square channels maintain pulse-length, volume-envelope, and sample-timing state. Channel 1 additionally participates in frequency sweep processing.



The wave channel maintains a sample index and reads waveform data from Wave RAM. The noise channel maintains LFSR and counter state to generate its output.



\### 5.2 Frame sequencer and timing



The APU is coordinated with the Game Boy divider register.



SameBoy tracks divider events using `div\_divider`. The source comments describe the DIV signal feeding the APU at 512 Hz, with further division generating 128 Hz and 64 Hz clocks.



`GB\_apu\_div\_event()` coordinates:

\- Channel length-counter updates.

\- Volume-envelope clocking.

\- Square-channel sweep updates.



The APU also advances channel sample generation through `GB\_apu\_run()`.



\### 5.3 Sound register access



`GB\_apu\_read()` and `GB\_apu\_write()` implement sound-register access. Wave RAM access is handled with additional behavior depending on channel activity and hardware model.



Relevant implementation:

\- `packages/sameboy/Core/apu.c`

\- `packages/sameboy/Core/apu.h`



\## 6. Joypad Input Interface



The Game Boy joypad register is located at `0xFF00`, also known as JOYP or P1.



The register uses selection bits to choose between directional input and button input. Its lower four bits report the selected inputs.



\### 6.1 Active-low input



The input bits are active-low:



\- `0` indicates a pressed button.

\- `1` indicates a released button.



The selection bits in the upper part of the register determine which input group is read.



\### 6.2 SameBoy implementation



`GB\_update\_joyp()` in `packages/sameboy/Core/joypad.c` updates the JOYP register based on the selected input group.



The implementation:

1\. Reads the previously reported lower four bits.

2\. Determines the selected input group from bits 4 and 5.

3\. Updates the lower four bits using the current input state.

4\. Detects newly pressed inputs.

5\. Updates the register's upper bits.



`GB\_joypad\_run()` handles input refreshes, selection switching delays, and joypad stability.



The joypad implementation is connected to CPU and timing behavior, allowing input state to be observed through the memory-mapped register.



\## 7. PuppetMon and SameBoy Integration



PuppetMon connects the SameBoy emulator to its WebAssembly frontend through `packages/sameboy-wasm/wrapper.c`.



The inspected wrapper demonstrates the following integration:



| Wrapper location | Operation | Purpose |

|---|---|---|

| Line 75 | `GB\_init(GB\_alloc(), GB\_MODEL\_CGB\_E)` | Allocates and initializes a CGB-E Game Boy instance |

| Line 228 | `GB\_run\_frame(console)` | Executes one emulation frame |

| Line 234 | `GB\_set\_key\_state(...)` | Forwards frontend key input to the emulator |

| Lines 50 and 324 | `GB\_set\_pixels\_output(...)` | Connects emulator pixel output to the frontend pixel buffer |



This wrapper forms the connection between the emulated hardware and the browser-facing application. Input events are forwarded to SameBoy, the emulator advances its frame, and generated pixel data is exposed to the frontend.



\## 8. Source Code Reference



The architecture described above was examined against the pinned SameBoy source included in PuppetMon.



| Component | Source files | Important functions or structures |

|---|---|---|

| Memory bus | `Core/memory.c`, `Core/memory.h` | `GB\_read\_memory()`, `GB\_write\_memory()`, `read\_map\[]`, `write\_map\[]` |

| MBC | `Core/mbc.c` | `GB\_update\_mbc\_mappings()` |

| CPU | `Core/gb.h`, `Core/sm83\_cpu.c` | CPU register state, `GB\_cpu\_run()` |

| Timing | `Core/timing.c`, `Core/timing.h` | `GB\_advance\_cycles()`, `GB\_timing\_sync()` |

| PPU | `Core/display.c`, `Core/display.h` | `GB\_display\_run()`, FIFO helpers, `render\_pixel\_if\_possible()` |

| APU | `Core/apu.c`, `Core/apu.h` | `GB\_apu\_run()`, `GB\_apu\_div\_event()`, `GB\_apu\_read()`, `GB\_apu\_write()` |

| Joypad | `Core/joypad.c`, `Core/joypad.h` | `GB\_update\_joyp()`, `GB\_joypad\_run()` |

| Frontend integration | `sameboy-wasm/wrapper.c` | `GB\_init()`, `GB\_run\_frame()`, `GB\_set\_key\_state()`, `GB\_set\_pixels\_output()` |



\## 9. Conclusion



The Game Boy's hardware is built around tightly coordinated CPU, memory, display, audio, and input subsystems. SameBoy models these components through separate modules while coordinating their execution through cycle-based timing and memory-mapped register access.



PuppetMon's WebAssembly wrapper exposes the emulator to its frontend by forwarding controller input, advancing emulation frames, and connecting pixel output. Examining these implementation details provides a practical understanding of how a Game Boy emulator reproduces the behavior of the original hardware.

