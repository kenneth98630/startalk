using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class AcWatch {
    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static readonly HashSet<string> STRICT_PROCS = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "sguard64.exe",
        "anticheatexpert.exe",
        "deltaforceclient-win64-shipping.exe",
        "valorant.exe",
        "valorant-win64-shipping.exe",
        "league of legends.exe",
        "easyanticheat.exe",
        "easyanticheat_eos.exe",
        "beclient_x64.exe",
        "beclient2.exe",
        "eaanticheat.gameservicelauncher.exe",
        "faceitclient.exe",
    };

    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    private static readonly Dictionary<string, string> GAME_WHITELIST = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
        { "valorant-win64-shipping.exe", "VALORANT" },
        { "valorant.exe", "VALORANT" },
        { "league of legends.exe", "英雄聯盟" },
        { "deltaforceclient-win64-shipping.exe", "三角洲行動" },
        { "cs2.exe", "CS2" },
        { "r5apex.exe", "Apex 英雄" },
        { "overwatch.exe", "守望先鋒" },
        { "tslgame.exe", "PUBG" },
        { "dota2.exe", "Dota 2" },
        { "genshinimpact.exe", "原神" },
        { "starrail.exe", "崩壞：星穹鐵道" },
        { "eldenring.exe", "艾爾登法環" },
        { "b1-win64-shipping.exe", "黑神話：悟空" },
        { "cyberpunk2077.exe", "賽博朋克 2077" },
        { "narakabladepoint.exe", "永劫無間" },
    };

    private static uint GetIdleSeconds() {
        try {
            LASTINPUTINFO lii = new LASTINPUTINFO();
            lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref lii)) return 0;
            uint elapsedMs = unchecked((uint)Environment.TickCount - lii.dwTime);
            return elapsedMs / 1000;
        } catch {
            return 0;
        }
    }

    private const int ERROR_NO_MORE_FILES = 18;

    internal static bool ResolveEnumerationOutcome(bool hitBothEarly, int nextWin32Error, bool hasAc) {
        if (hitBothEarly) return true;
        if (nextWin32Error == ERROR_NO_MORE_FILES) return true;
        // Abnormal enumeration interruption: keep positive AC detection (fail-safe 1),
        // but NEVER report clean 0 when AC was not detected (return false -> '?' fallback).
        return hasAc;
    }

    private static bool ScanSnapshot(out bool hasAc, out string game) {
        hasAc = false;
        game = "";
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == INVALID_HANDLE_VALUE) return false;
        try {
            PROCESSENTRY32W pe = new PROCESSENTRY32W();
            pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (!Process32FirstW(snap, ref pe)) return false;
            bool hitBoth = false;
            int nextErr = ERROR_NO_MORE_FILES;
            while (true) {
                string exe = pe.szExeFile;
                if (!string.IsNullOrEmpty(exe)) {
                    if (!hasAc && STRICT_PROCS.Contains(exe)) {
                        hasAc = true;
                    }
                    if (game.Length == 0) {
                        string label;
                        if (GAME_WHITELIST.TryGetValue(exe, out label)) {
                            game = label;
                        }
                    }
                    if (hasAc && game.Length > 0) {
                        hitBoth = true;
                        break;
                    }
                }
                if (!Process32NextW(snap, ref pe)) {
                    nextErr = Marshal.GetLastWin32Error();
                    break;
                }
            }
            if (!ResolveEnumerationOutcome(hitBoth, nextErr, hasAc)) {
                hasAc = false;
                game = "";
                return false;
            }
            return true;
        } catch {
            hasAc = false;
            game = "";
            return false;
        } finally {
            CloseHandle(snap);
        }
    }

    internal static string FormatScanResult(string reqId, bool snapshotOk, bool hasAc, uint idle, string game) {
        string acFlag = snapshotOk ? (hasAc ? "1" : "0") : "?";
        string safeGame = snapshotOk ? (game ?? "") : "";
        return "S|" + reqId + "|" + acFlag + "|" + idle + "|" + safeGame;
    }

    internal static void EvaluateProcessNames(IEnumerable<string> exeNames, out bool hasAc, out string game) {
        hasAc = false;
        game = "";
        if (exeNames == null) return;
        foreach (string exe in exeNames) {
            if (string.IsNullOrEmpty(exe)) continue;
            if (!hasAc && STRICT_PROCS.Contains(exe)) hasAc = true;
            if (game.Length == 0) {
                string label;
                if (GAME_WHITELIST.TryGetValue(exe, out label)) game = label;
            }
            if (hasAc && game.Length > 0) break;
        }
    }

    private static string CheckCombined(string reqId) {
        uint idle = GetIdleSeconds();
        bool hasAc;
        string game;
        bool ok = ScanSnapshot(out hasAc, out game);
        return FormatScanResult(reqId, ok, hasAc, idle, game);
    }

    private static string CheckPresence() {
        uint idle = GetIdleSeconds();
        bool hasAc;
        string game;
        bool ok = ScanSnapshot(out hasAc, out game);
        return "P|" + idle + "|" + (ok ? game : "");
    }

    private static string CheckProcesses() {
        bool hasAc;
        string game;
        bool ok = ScanSnapshot(out hasAc, out game);
        if (!ok) return "?";
        return hasAc ? "1" : "0";
    }

    static void Main(string[] args) {
        try {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
        } catch {}
        int parentPid = 0;
        for (int i = 0; i < args.Length - 1; i++) {
            if (args[i] == "--parent-pid") {
                int.TryParse(args[i + 1], out parentPid);
            }
        }
        if (parentPid > 0) {
            Thread watch = new Thread(() => {
                try {
                    using (Process p = Process.GetProcessById(parentPid)) {
                        p.WaitForExit();
                    }
                } catch {}
                Environment.Exit(0);
            });
            watch.IsBackground = true;
            watch.Start();
        }

        string line;
        while ((line = Console.ReadLine()) != null) {
            string cmd = line.Trim();
            if (cmd == "quit") break;
            if (cmd == "check") {
                Console.WriteLine(CheckProcesses());
                Console.Out.Flush();
            } else if (cmd.StartsWith("check ")) {
                string reqId = cmd.Substring(6).Trim();
                Console.WriteLine("C|" + reqId + "|" + CheckProcesses());
                Console.Out.Flush();
            } else if (cmd.StartsWith("scan ")) {
                string reqId = cmd.Substring(5).Trim();
                Console.WriteLine(CheckCombined(reqId));
                Console.Out.Flush();
            } else if (cmd == "presence") {
                Console.WriteLine(CheckPresence());
                Console.Out.Flush();
            }
        }
    }
}

#if AC_TEST_HARNESS
static class AcWatchHarnessMain {
    static int Main(string[] args) {
        bool hasAc;
        string game;
        // 1) Both AC and game hit (different processes, game appears after AC so loop must not early-break on AC alone)
        AcWatch.EvaluateProcessNames(new[] { "sguard64.exe", "cs2.exe" }, out hasAc, out game);
        if (!hasAc || game != "CS2") { Console.Error.WriteLine("FAIL case1"); return 1; }
        if (AcWatch.FormatScanResult("7", true, hasAc, 12, game) != "S|7|1|12|CS2") { Console.Error.WriteLine("FAIL case1 fmt"); return 1; }

        // 2) Game appears BEFORE AC (loop must not early-break on game alone)
        AcWatch.EvaluateProcessNames(new[] { "cs2.exe", "easyanticheat.exe" }, out hasAc, out game);
        if (!hasAc || game != "CS2") { Console.Error.WriteLine("FAIL case2"); return 2; }

        // 3) Only AC
        AcWatch.EvaluateProcessNames(new[] { "beclient_x64.exe", "notepad.exe" }, out hasAc, out game);
        if (!hasAc || game != "") { Console.Error.WriteLine("FAIL case3"); return 3; }

        // 4) Only game
        AcWatch.EvaluateProcessNames(new[] { "eldenring.exe", "explorer.exe" }, out hasAc, out game);
        if (hasAc || game != "艾爾登法環") { Console.Error.WriteLine("FAIL case4"); return 4; }

        // 5) Neither
        AcWatch.EvaluateProcessNames(new[] { "explorer.exe", "chrome.exe" }, out hasAc, out game);
        if (hasAc || game != "") { Console.Error.WriteLine("FAIL case5"); return 5; }

        // 6) Snapshot failure -> '?' and empty game
        if (AcWatch.FormatScanResult("9", false, true, 42, "CS2") != "S|9|?|42|") { Console.Error.WriteLine("FAIL case6"); return 6; }

        // 7) Process32NextW enumeration error distinction (ERROR_NO_MORE_FILES=18 vs interrupted)
        if (!AcWatch.ResolveEnumerationOutcome(false, 18, false)) { Console.Error.WriteLine("FAIL case7 normal EOF"); return 7; }
        if (!AcWatch.ResolveEnumerationOutcome(true, 5, true)) { Console.Error.WriteLine("FAIL case7 hitBoth"); return 7; }
        if (AcWatch.ResolveEnumerationOutcome(false, 5, false)) { Console.Error.WriteLine("FAIL case7 abnormal clean must fail-safe to ?"); return 7; }
        if (!AcWatch.ResolveEnumerationOutcome(false, 5, true)) { Console.Error.WriteLine("FAIL case7 abnormal with AC hit must preserve 1"); return 7; }

        Console.WriteLine("AC_WATCH_HARNESS_OK");
        return 0;
    }
}
#endif
