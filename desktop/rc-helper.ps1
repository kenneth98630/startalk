[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class StarTalkInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  private const uint INPUT_MOUSE = 0;
  private const uint INPUT_KEYBOARD = 1;
  private const uint MOUSEEVENTF_MOVE = 0x0001;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const uint KEYEVENTF_UNICODE = 0x0004;

  private static int lastX = int.MinValue;
  private static int lastY = int.MinValue;
  private static long localYieldUntil = 0;
  private static readonly HashSet<ushort> heldKeys = new HashSet<ushort>();
  private static readonly HashSet<string> heldButtons = new HashSet<string>();

  private static bool IsLocalUserControlling() {
    long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    if (now < localYieldUntil) return true;
    POINT cur;
    if (lastX != int.MinValue && GetCursorPos(out cur)) {
      int dx = Math.Abs(cur.X - lastX);
      int dy = Math.Abs(cur.Y - lastY);
      if (dx > 10 || dy > 10) {
        localYieldUntil = now + 1500;
        lastX = int.MinValue;
        lastY = int.MinValue;
        return true;
      }
    }
    return false;
  }

  private static void ToAbs(int px, int py, out int ax, out int ay) {
    int vx = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
    int vy = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
    int vw = Math.Max(1, GetSystemMetrics(78)); // SM_CXVIRTUALSCREEN
    int vh = Math.Max(1, GetSystemMetrics(79)); // SM_CYVIRTUALSCREEN
    ax = (int)Math.Round(((px - vx) * 65535.0) / Math.Max(1, vw - 1));
    ay = (int)Math.Round(((py - vy) * 65535.0) / Math.Max(1, vh - 1));
  }

  public static void Move(int px, int py) {
    if (IsLocalUserControlling()) return;
    int ax, ay;
    ToAbs(px, py, out ax, out ay);
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].U.mi.dx = ax;
    inp[0].U.mi.dy = ay;
    inp[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    lastX = px;
    lastY = py;
  }

  public static void MouseButton(string button, bool down, int px, int py) {
    if (IsLocalUserControlling()) return;
    Move(px, py);
    uint flag = 0;
    if (button == "left") flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    else if (button == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    else if (button == "middle") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    if (flag == 0) return;
    if (down) heldButtons.Add(button); else heldButtons.Remove(button);
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].U.mi.dwFlags = flag;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Wheel(int delta) {
    if (IsLocalUserControlling()) return;
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].U.mi.mouseData = unchecked((uint)delta);
    inp[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  private static bool IsExtended(ushort vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5;
  }

  public static void Key(ushort vk, bool down) {
    if (vk == 0) return;
    // Block Win+L / Ctrl+Alt+Del safety combos
    bool ctrlHeld = heldKeys.Contains(0x11) || heldKeys.Contains(0xA2) || heldKeys.Contains(0xA3);
    bool altHeld = heldKeys.Contains(0x12) || heldKeys.Contains(0xA4) || heldKeys.Contains(0xA5);
    if (vk == 0x2E && ctrlHeld && altHeld) return;
    if (vk == 0x4C && (heldKeys.Contains(0x5B) || heldKeys.Contains(0x5C))) return;
    if (down) heldKeys.Add(vk); else heldKeys.Remove(vk);
    uint flags = down ? 0u : KEYEVENTF_KEYUP;
    if (IsExtended(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_KEYBOARD;
    inp[0].U.ki.wVk = vk;
    inp[0].U.ki.dwFlags = flags;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Text(string str) {
    if (string.IsNullOrEmpty(str)) return;
    foreach (char ch in str) {
      INPUT[] inp = new INPUT[2];
      inp[0].type = INPUT_KEYBOARD;
      inp[0].U.ki.wScan = ch;
      inp[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
      inp[1].type = INPUT_KEYBOARD;
      inp[1].U.ki.wScan = ch;
      inp[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void ReleaseAll() {
    foreach (ushort vk in new List<ushort>(heldKeys)) {
      uint flags = KEYEVENTF_KEYUP | (IsExtended(vk) ? KEYEVENTF_EXTENDEDKEY : 0u);
      INPUT[] inp = new INPUT[1];
      inp[0].type = INPUT_KEYBOARD;
      inp[0].U.ki.wVk = vk;
      inp[0].U.ki.dwFlags = flags;
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
    heldKeys.Clear();
    foreach (string btn in new List<string>(heldButtons)) {
      uint flag = btn == "left" ? MOUSEEVENTF_LEFTUP : (btn == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP);
      INPUT[] inp = new INPUT[1];
      inp[0].type = INPUT_MOUSE;
      inp[0].U.mi.dwFlags = flag;
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
    heldButtons.Clear();
    lastX = int.MinValue;
    lastY = int.MinValue;
    localYieldUntil = 0;
  }
}
"@

try {
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
      $ev = $line | ConvertFrom-Json
      switch ($ev.kind) {
        'move' { [StarTalkInput]::Move([int]$ev.px, [int]$ev.py) }
        'down' {
          $b = if ($null -ne $ev.button) { [string]$ev.button } elseif ([int]$ev.btn -eq 2) { 'right' } elseif ([int]$ev.btn -eq 1) { 'middle' } else { 'left' }
          [StarTalkInput]::MouseButton($b, $true, [int]$ev.px, [int]$ev.py)
        }
        'up' {
          $b = if ($null -ne $ev.button) { [string]$ev.button } elseif ([int]$ev.btn -eq 2) { 'right' } elseif ([int]$ev.btn -eq 1) { 'middle' } else { 'left' }
          [StarTalkInput]::MouseButton($b, $false, [int]$ev.px, [int]$ev.py)
        }
        'wheel' {
          if ($null -ne $ev.px -and $null -ne $ev.py) { [StarTalkInput]::Move([int]$ev.px, [int]$ev.py) }
          $d = if ($null -ne $ev.dy) { [int]$ev.dy } else { [int]$ev.delta }
          [StarTalkInput]::Wheel($d)
        }
        'keydown' { [StarTalkInput]::Key([uint16]$ev.vk, $true) }
        'keyup'   { [StarTalkInput]::Key([uint16]$ev.vk, $false) }
        'text' { [StarTalkInput]::Text([string]$ev.text) }
        'releaseAll' { [StarTalkInput]::ReleaseAll() }
      }
    } catch {}
  }
} finally {
  [StarTalkInput]::ReleaseAll()
}
