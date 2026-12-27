using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace StarTalkRC {
  static class Program {
    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT {
      public uint type;
      public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion {
      [FieldOffset(0)] public MOUSEINPUT mi;
      [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT {
      public int dx;
      public int dy;
      public uint mouseData;
      public uint dwFlags;
      public uint time;
      public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT {
      public ushort wVk;
      public ushort wScan;
      public uint dwFlags;
      public uint time;
      public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    static extern uint MapVirtualKey(uint uCode, uint uMapType);

#if RC_TEST_HARNESS
    static int testFailSendRemaining = 0;
    static POINT testCursor = new POINT { X = 0, Y = 0 };
    static long testNowMs = 0;
    static long NowMs() { return testNowMs; }
    static uint InjectInput(INPUT[] inputs) {
      if (testFailSendRemaining > 0) {
        testFailSendRemaining--;
        Console.WriteLine("INJECT_FAIL|" + DescribeInput(inputs[0]));
        Console.Out.Flush();
        return 0;
      }
      if (inputs.Length > 0 && inputs[0].type == INPUT_MOUSE && (inputs[0].U.mi.dwFlags & MOUSEEVENTF_MOVE) != 0) {
        // Approximate virtual desktop inverse for fake cursor tracking in harness
        testCursor.X = (int)Math.Round((inputs[0].U.mi.dx / 65535.0) * 1919.0);
        testCursor.Y = (int)Math.Round((inputs[0].U.mi.dy / 65535.0) * 1079.0);
      }
      Console.WriteLine("INJECT_OK|" + DescribeInput(inputs[0]));
      Console.Out.Flush();
      return (uint)inputs.Length;
    }
    static string DescribeInput(INPUT inp) {
      if (inp.type == INPUT_KEYBOARD) {
        bool up = (inp.U.ki.dwFlags & KEYEVENTF_KEYUP) != 0;
        return "KEY|" + (up ? "UP" : "DOWN") + "|" + inp.U.ki.wVk;
      }
      return "MOUSE|" + inp.U.mi.dwFlags.ToString("X");
    }
    static bool QueryCursorPos(out POINT pt) { pt = testCursor; return true; }
    static int QuerySystemMetrics(int idx) {
      if (idx == 76 || idx == 77) return 0;
      if (idx == 78) return 1920;
      if (idx == 79) return 1080;
      return 0;
    }
#else
    static long NowMs() { return clock.ElapsedMilliseconds; }
    static uint InjectInput(INPUT[] inputs) { return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))); }
    static bool QueryCursorPos(out POINT pt) { return GetCursorPos(out pt); }
    static int QuerySystemMetrics(int idx) { return GetSystemMetrics(idx); }
#endif

    static bool SendInputWithRetry(INPUT[] inputs, int maxAttempts = 3) {
      for (int attempt = 0; attempt < maxAttempts; attempt++) {
        if (InjectInput(inputs) > 0) return true;
#if !RC_TEST_HARNESS
        if (attempt + 1 < maxAttempts) Thread.Sleep(4);
#endif
      }
      return false;
    }

    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr hObject);

    const uint SYNCHRONIZE = 0x00100000;
    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint MOUSEEVENTF_HWHEEL = 0x01000;
    const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;

    static readonly object syncLock = new object();
    static readonly Stopwatch clock = Stopwatch.StartNew();
    static int lastX = int.MinValue;
    static int lastY = int.MinValue;
    static int prevX = int.MinValue;
    static int prevY = int.MinValue;
    static long lastSendMs = 0;
    static long localYieldUntilMs = 0;
    static readonly HashSet<ushort> heldKeys = new HashSet<ushort>();
    static readonly HashSet<string> heldButtons = new HashSet<string>();

    static void EnablePerMonitorDpi() {
      try {
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
        if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
      } catch {}
      try { SetProcessDPIAware(); } catch {}
    }

    static bool IsLocalUserControlling() {
      long now = NowMs();
      if (now < localYieldUntilMs) return true;
      POINT cur;
      if (lastX != int.MinValue && QueryCursorPos(out cur)) {
        int dx = Math.Abs(cur.X - lastX);
        int dy = Math.Abs(cur.Y - lastY);
        if (dx > 12 || dy > 12) {
          // SendInput is queued asynchronously; within 80ms cursor may still be at prevX/prevY or in transit.
          bool inFlight = (now - lastSendMs) <= 80 && prevX != int.MinValue && (
            (Math.Abs(cur.X - prevX) <= 12 && Math.Abs(cur.Y - prevY) <= 12) ||
            (cur.X >= Math.Min(prevX, lastX) - 12 && cur.X <= Math.Max(prevX, lastX) + 12 &&
             cur.Y >= Math.Min(prevY, lastY) - 12 && cur.Y <= Math.Max(prevY, lastY) + 12)
          );
          if (inFlight) return false;
          localYieldUntilMs = now + 1500;
          lastX = int.MinValue;
          lastY = int.MinValue;
          prevX = int.MinValue;
          prevY = int.MinValue;
          ReleaseHeldButtonsLocked(false);
          ReleaseHeldKeysLocked(false);
          return true;
        }
      }
      return false;
    }

    static void ToAbs(int px, int py, out int ax, out int ay, out int cx, out int cy) {
      int vx = QuerySystemMetrics(76); // SM_XVIRTUALSCREEN
      int vy = QuerySystemMetrics(77); // SM_YVIRTUALSCREEN
      int vw = Math.Max(1, QuerySystemMetrics(78)); // SM_CXVIRTUALSCREEN
      int vh = Math.Max(1, QuerySystemMetrics(79)); // SM_CYVIRTUALSCREEN
      cx = Math.Max(vx, Math.Min(vx + vw - 1, px));
      cy = Math.Max(vy, Math.Min(vy + vh - 1, py));
      ax = (int)Math.Round(((cx - vx) * 65535.0) / Math.Max(1, vw - 1));
      ay = (int)Math.Round(((cy - vy) * 65535.0) / Math.Max(1, vh - 1));
    }

    static bool MoveRawLocked(int px, int py) {
      int ax, ay, cx, cy;
      ToAbs(px, py, out ax, out ay, out cx, out cy);
      POINT before;
      if (QueryCursorPos(out before)) {
        prevX = before.X;
        prevY = before.Y;
      } else {
        prevX = lastX;
        prevY = lastY;
      }
      INPUT[] inp = new INPUT[1];
      inp[0].type = INPUT_MOUSE;
      inp[0].U.mi.dx = ax;
      inp[0].U.mi.dy = ay;
      inp[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
      uint sent = InjectInput(inp);
      if (sent == 0) {
        // UIPI blocked SendInput (e.g., over an elevated Admin window) — do NOT update lastX/lastY
        lastX = int.MinValue;
        lastY = int.MinValue;
        prevX = int.MinValue;
        prevY = int.MinValue;
        return false;
      }
      // Record the intended clamped target coordinate so async SendInput delivery never false-triggers local yield.
      lastX = cx;
      lastY = cy;
      lastSendMs = NowMs();
      return true;
    }

    static void Move(int px, int py) {
      lock (syncLock) {
        if (IsLocalUserControlling()) return;
        MoveRawLocked(px, py);
      }
    }

    static void MouseButton(string button, bool down, int px, int py) {
      lock (syncLock) {
        uint flag = 0;
        if (button == "left") flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        else if (button == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        else if (button == "middle") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        if (flag == 0) return;

        if (!down) {
          // Only release buttons this helper actually holds (never release local user's own button after yield!).
          if (!heldButtons.Contains(button)) return;
          bool localControlling = IsLocalUserControlling();
          // Re-check after IsLocalUserControlling() because takeover calls ReleaseHeldButtonsLocked(false).
          if (!heldButtons.Contains(button)) return;
          if (!localControlling) MoveRawLocked(px, py);
          INPUT[] upInp = new INPUT[1];
          upInp[0].type = INPUT_MOUSE;
          upInp[0].U.mi.dwFlags = flag;
          if (SendInputWithRetry(upInp, 3)) {
            heldButtons.Remove(button);
          }
          return;
        }

        if (IsLocalUserControlling()) return;
        if (!MoveRawLocked(px, py)) return;
        INPUT[] inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].U.mi.dwFlags = flag;
        if (InjectInput(inp) > 0) {
          heldButtons.Add(button);
        }
      }
    }

    static void Wheel(int px, int py, bool hasPos, int dx, int dy) {
      lock (syncLock) {
        if (IsLocalUserControlling()) return;
        if (hasPos) MoveRawLocked(px, py);
        if (dy != 0) {
          INPUT[] inp = new INPUT[1];
          inp[0].type = INPUT_MOUSE;
          inp[0].U.mi.mouseData = unchecked((uint)dy);
          inp[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
          InjectInput(inp);
        }
        if (dx != 0) {
          INPUT[] inp = new INPUT[1];
          inp[0].type = INPUT_MOUSE;
          inp[0].U.mi.mouseData = unchecked((uint)dx);
          inp[0].U.mi.dwFlags = MOUSEEVENTF_HWHEEL;
          InjectInput(inp);
        }
      }
    }

    static bool IsExtended(ushort vk) {
      return (vk >= 0x21 && vk <= 0x28)
        || vk == 0x2C || vk == 0x2D || vk == 0x2E
        || vk == 0x5B || vk == 0x5C || vk == 0x5D
        || vk == 0x6F || vk == 0x90
        || vk == 0xA3 || vk == 0xA5;
    }

    static void Key(ushort vk, bool down) {
      if (vk == 0) return;
      lock (syncLock) {
        if (down) {
          if (IsLocalUserControlling()) return;
          bool ctrlHeld = heldKeys.Contains(0x11) || heldKeys.Contains(0xA2) || heldKeys.Contains(0xA3);
          bool altHeld = heldKeys.Contains(0x12) || heldKeys.Contains(0xA4) || heldKeys.Contains(0xA5);
          if (vk == 0x2E && ctrlHeld && altHeld) return;
          if (vk == 0x4C && (heldKeys.Contains(0x5B) || heldKeys.Contains(0x5C))) return;
          uint flags = IsExtended(vk) ? KEYEVENTF_EXTENDEDKEY : 0u;
          ushort scan = (ushort)(MapVirtualKey(vk, 0) & 0xFFFF);
          INPUT[] inp = new INPUT[1];
          inp[0].type = INPUT_KEYBOARD;
          inp[0].U.ki.wVk = vk;
          inp[0].U.ki.wScan = scan;
          inp[0].U.ki.dwFlags = flags;
          // Record held key ONLY when SendInput actually succeeds!
          if (InjectInput(inp) > 0) {
            heldKeys.Add(vk);
          }
          return;
        }

        // Only release keys actually held by this helper (never release local user's own keys!).
        if (!heldKeys.Contains(vk)) return;
        uint upFlags = KEYEVENTF_KEYUP | (IsExtended(vk) ? KEYEVENTF_EXTENDEDKEY : 0u);
        ushort upScan = (ushort)(MapVirtualKey(vk, 0) & 0xFFFF);
        INPUT[] upInp = new INPUT[1];
        upInp[0].type = INPUT_KEYBOARD;
        upInp[0].U.ki.wVk = vk;
        upInp[0].U.ki.wScan = upScan;
        upInp[0].U.ki.dwFlags = upFlags;
        if (SendInputWithRetry(upInp, 3)) {
          heldKeys.Remove(vk);
        }
      }
    }

    static void Text(string str) {
      if (string.IsNullOrEmpty(str)) return;
      lock (syncLock) {
        if (IsLocalUserControlling()) return;
        for (int i = 0; i < str.Length; i++) {
          char ch = str[i];
          if (char.IsHighSurrogate(ch) && i + 1 < str.Length && char.IsLowSurrogate(str[i + 1])) {
            char low = str[++i];
            INPUT[] pair = new INPUT[4];
            pair[0].type = INPUT_KEYBOARD; pair[0].U.ki.wScan = ch; pair[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
            pair[1].type = INPUT_KEYBOARD; pair[1].U.ki.wScan = low; pair[1].U.ki.dwFlags = KEYEVENTF_UNICODE;
            pair[2].type = INPUT_KEYBOARD; pair[2].U.ki.wScan = ch; pair[2].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            pair[3].type = INPUT_KEYBOARD; pair[3].U.ki.wScan = low; pair[3].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            InjectInput(pair);
          } else {
            INPUT[] inp = new INPUT[2];
            inp[0].type = INPUT_KEYBOARD; inp[0].U.ki.wScan = ch; inp[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
            inp[1].type = INPUT_KEYBOARD; inp[1].U.ki.wScan = ch; inp[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            InjectInput(inp);
          }
        }
      }
    }

    static void ReleaseHeldButtonsLocked(bool forceClear) {
      foreach (string btn in new List<string>(heldButtons)) {
        uint flag = btn == "left" ? MOUSEEVENTF_LEFTUP : (btn == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP);
        INPUT[] inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].U.mi.dwFlags = flag;
        if (SendInputWithRetry(inp, 3) || forceClear) {
          heldButtons.Remove(btn);
        }
      }
    }

    static void ReleaseHeldKeysLocked(bool forceClear) {
      foreach (ushort vk in new List<ushort>(heldKeys)) {
        uint flags = KEYEVENTF_KEYUP | (IsExtended(vk) ? KEYEVENTF_EXTENDEDKEY : 0u);
        ushort scan = (ushort)(MapVirtualKey(vk, 0) & 0xFFFF);
        INPUT[] inp = new INPUT[1];
        inp[0].type = INPUT_KEYBOARD;
        inp[0].U.ki.wVk = vk;
        inp[0].U.ki.wScan = scan;
        inp[0].U.ki.dwFlags = flags;
        if (SendInputWithRetry(inp, 3) || forceClear) {
          heldKeys.Remove(vk);
        }
      }
    }

    static void ReleaseAll(bool finalShutdown = false) {
      lock (syncLock) {
        ReleaseHeldKeysLocked(finalShutdown);
        ReleaseHeldButtonsLocked(finalShutdown);
        lastX = int.MinValue;
        lastY = int.MinValue;
        prevX = int.MinValue;
        prevY = int.MinValue;
        lastSendMs = 0;
        // Preserve localYieldUntilMs on ordinary releaseAll so remote peers cannot bypass local takeover yield!
        if (finalShutdown) localYieldUntilMs = 0;
      }
    }

    static int GetInt(Dictionary<string, object> d, string key, int def = 0) {
      object v;
      if (!d.TryGetValue(key, out v) || v == null) return def;
      try { return Convert.ToInt32(v); } catch { return def; }
    }

    static string GetStr(Dictionary<string, object> d, string key, string def = "") {
      object v;
      if (!d.TryGetValue(key, out v) || v == null) return def;
      return Convert.ToString(v) ?? def;
    }

    static string ResolveButton(Dictionary<string, object> d) {
      string b = GetStr(d, "button", "");
      if (!string.IsNullOrEmpty(b)) return b;
      int n = GetInt(d, "btn", 0);
      return n == 2 ? "right" : (n == 1 ? "middle" : "left");
    }

    static int Main(string[] args) {
      Console.InputEncoding = Encoding.UTF8;
      Console.OutputEncoding = Encoding.UTF8;
      EnablePerMonitorDpi();

      uint parentPid = 0;
      for (int i = 0; i < args.Length; i++) {
        if (args[i] == "--parent-pid" && i + 1 < args.Length) uint.TryParse(args[++i], out parentPid);
      }

      if (parentPid > 0) {
        Thread watchdog = new Thread(() => {
          IntPtr hParent = OpenProcess(SYNCHRONIZE, false, parentPid);
          if (hParent != IntPtr.Zero) {
            WaitForSingleObject(hParent, 0xFFFFFFFF);
            CloseHandle(hParent);
            ReleaseAll();
            Environment.Exit(0);
          } else {
            try {
              using (Process p = Process.GetProcessById((int)parentPid)) {
                p.WaitForExit();
              }
            } catch {}
            ReleaseAll();
            Environment.Exit(0);
          }
        });
        watchdog.IsBackground = true;
        watchdog.Start();
      }

      JavaScriptSerializer json = new JavaScriptSerializer();
      try {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
          if (string.IsNullOrWhiteSpace(line)) continue;
          try {
            var ev = json.Deserialize<Dictionary<string, object>>(line);
            if (ev == null) continue;
            string kind = GetStr(ev, "kind", "");
            switch (kind) {
              case "move":
                Move(GetInt(ev, "px"), GetInt(ev, "py"));
                break;
              case "down":
                MouseButton(ResolveButton(ev), true, GetInt(ev, "px"), GetInt(ev, "py"));
                break;
              case "up":
                MouseButton(ResolveButton(ev), false, GetInt(ev, "px"), GetInt(ev, "py"));
                break;
              case "wheel":
                bool hasPos = ev.ContainsKey("px") && ev.ContainsKey("py");
                int dx = GetInt(ev, "dx", 0);
                int dy = ev.ContainsKey("dy") ? GetInt(ev, "dy", 0) : GetInt(ev, "delta", 0);
                Wheel(GetInt(ev, "px"), GetInt(ev, "py"), hasPos, dx, dy);
                break;
              case "keydown":
                Key((ushort)GetInt(ev, "vk"), true);
                break;
              case "keyup":
                Key((ushort)GetInt(ev, "vk"), false);
                break;
              case "text":
                Text(GetStr(ev, "text", ""));
                break;
              case "releaseAll":
                ReleaseAll(false);
                break;
#if RC_TEST_HARNESS
              case "_testFailNext":
                testFailSendRemaining = GetInt(ev, "count", 1);
                break;
              case "_testSetCursor":
                testCursor.X = GetInt(ev, "x", 0);
                testCursor.Y = GetInt(ev, "y", 0);
                break;
              case "_testAdvanceMs":
                testNowMs += GetInt(ev, "ms", 0);
                break;
              case "_testDump":
                Console.WriteLine("STATE|keys=" + heldKeys.Count + "|btns=" + heldButtons.Count + "|yieldUntil=" + localYieldUntilMs + "|now=" + testNowMs);
                Console.Out.Flush();
                break;
#endif
            }
          } catch {}
        }
      } finally {
        ReleaseAll(true);
      }
      return 0;
    }
  }
}
