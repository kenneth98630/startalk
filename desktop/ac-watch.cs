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

    private static string CheckPresence() {
        uint idle = GetIdleSeconds();
        string game = "";
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap != IntPtr.Zero && snap != INVALID_HANDLE_VALUE) {
            try {
                PROCESSENTRY32W pe = new PROCESSENTRY32W();
                pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snap, ref pe)) {
                    do {
                        string label;
                        if (!string.IsNullOrEmpty(pe.szExeFile) && GAME_WHITELIST.TryGetValue(pe.szExeFile, out label)) {
                            game = label;
                            break;
                        }
                    } while (Process32NextW(snap, ref pe));
                }
            } catch {} finally {
                CloseHandle(snap);
            }
        }
        return "P|" + idle + "|" + game;
    }

    private static string CheckProcesses() {
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == INVALID_HANDLE_VALUE) return "?";
        try {
            PROCESSENTRY32W pe = new PROCESSENTRY32W();
            pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (!Process32FirstW(snap, ref pe)) return "?";
            do {
                if (!string.IsNullOrEmpty(pe.szExeFile) && STRICT_PROCS.Contains(pe.szExeFile)) {
                    return "1";
                }
            } while (Process32NextW(snap, ref pe));
            return "0";
        } catch {
            return "?";
        } finally {
            CloseHandle(snap);
        }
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
            } else if (cmd == "presence") {
                Console.WriteLine(CheckPresence());
                Console.Out.Flush();
            }
        }
    }
}
