using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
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
            }
        }
    }
}
