# Hardware Trojan Detection System

Offline single-page digital logic simulator demonstrating how a reference circuit and a monitored circuit are compared bit-by-bit using XOR (`7486`), NOT (`7404`), and AND (`7408`) gates, latched by a D flip-flop (`7474`), and tracked by a 4-bit saturating counter (`7493`).

## How to Open

1. Open the `trojan-simulator` folder.
2. Double-click `index.html` to open it in **Chrome**, **Edge**, or **Firefox** (runs completely offline with no server or network calls).
3. Optional: enable the **Buzzer sound** checkbox before running fault scenarios or streaming data if you want audible feedback.

## Four-Step Live Demo Script

1. **Reset (Clean Starting State)**
   - Click **Reset alert** (or press `R`) or **Clear all** to confirm the `7474` alert latch is cleared (`Q = 0`), the green **SAFE LED** is ON, the red **TROJAN ALERT LED** is OFF, and the status banner reads `SAFE: all bits match`.

2. **Matching Outputs (Scenario 1)**
   - Click **1. All match** (or press `1`) to load `A = 101101` and `B = 101101`, then click **Run comparison** (or press `Enter`).
   - All XOR bits compute to `000000` (`X = 1`, `MISMATCH = 0`), the **SAFE LED** stays ON, and the log records a `MATCH`.

3. **Fault Case (Scenario 2 or 3)**
   - Click **2. One-bit fault** (or press `2`) to load `A = 101101` and `B = 101001`, then click **Run comparison** (or press `Enter`).
   - Watch the XOR row animate left-to-right and highlight bit `2` in red (`XOR = 000100`). `X` drops to `0` (`MISMATCH = 1`), pulling `/PRE` low on the `7474` flip-flop to latch `Q = 1`, lighting the **TROJAN ALERT LED**, sounding the buzzer (if enabled), and incrementing the `7493` mismatch counter.
   - Optionally demonstrate **3. All bits differ** (`3`, `000000` vs `111111`) to show multi-bit fault detection.

4. **Latch Check (Scenario 4) & Continuous Mass Stream**
   - Without resetting, click **4. Latch check** (or press `4`) to load matching outputs `A = 110010` and `B = 110010`, then click **Run comparison** (or press `Enter`). Even though `XOR = 000000`, `Q` remains `1` and the amber banner warns: `"Outputs match now, but the alert is latched until Reset."`
   - To run data continuously one vector after another in mass, click **Start Mass Stream** (or press `S`). Choose `Mixed (Auto Fault)`, `Clean Only`, or `Always Fault`, and `Fast (280 ms)` or `Demo (850 ms)`. Press **Reset alert** (`R`) while streaming to clear the latch on the fly while preserving the mismatch counter and test log.

## Keyboard Shortcuts

- `Enter`: Run comparison
- `S`: Start / Stop continuous Mass Stream
- `R`: Reset alert latch (when not typing in A/B)
- `1`–`4`: Load Demo Scenario 1–4 (when not typing in A/B)
