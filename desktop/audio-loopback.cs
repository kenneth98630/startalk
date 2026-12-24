using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace StarTalkAudio {
  [ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAgileObject { }

  [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceAsyncOperation {
    void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
  }

  [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceCompletionHandler {
    void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
  }

  [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioClient {
    [PreserveSig] int Initialize(int ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
    [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
    [PreserveSig] int GetStreamLatency(out long phnsLatency);
    [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);
    [PreserveSig] int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
    [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
    [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr eventHandle);
    [PreserveSig] int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
  }

  [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioCaptureClient {
    [PreserveSig] int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
    [PreserveSig] int ReleaseBuffer(uint NumFramesRead);
    [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
  }

  [StructLayout(LayoutKind.Sequential)]
  struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
    public uint TargetProcessId;
    public uint ProcessLoopbackMode;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct AUDIOCLIENT_ACTIVATION_PARAMS {
    public uint ActivationType;
    public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct BLOB {
    public uint cbSize;
    public IntPtr pBlobData;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROPVARIANT {
    public ushort vt;
    public ushort wReserved1;
    public ushort wReserved2;
    public ushort wReserved3;
    public BLOB blob;
  }

  class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject {
    public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
    public int Hr = -1;
    public IAudioClient Client = null;

    public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op) {
      try {
        object obj;
        op.GetActivateResult(out Hr, out obj);
        if (Hr >= 0 && obj != null) {
          Client = obj as IAudioClient;
        }
      } catch (Exception ex) {
        Hr = Marshal.GetHRForException(ex);
      } finally {
        Done.Set();
      }
    }
  }

  static class Program {
    private const string VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK = "VAD\\Process_Loopback";
    private const ushort VT_BLOB = 65;
    private const uint AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
    private const uint PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0;
    private const uint PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1;
    private const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    private const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    private const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    private const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    private const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x00000002;

    [DllImport("mmdevapi.dll", ExactSpelling = true, PreserveSig = true)]
    private static extern int ActivateAudioInterfaceAsync(
      [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
      [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
      ref PROPVARIANT activationParams,
      IActivateAudioInterfaceCompletionHandler completionHandler,
      out IActivateAudioInterfaceAsyncOperation activationOperation
    );

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateEvent(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForMultipleObjects(uint nCount, IntPtr[] lpHandles, bool bWaitAll, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr hObject);

    private const uint SYNCHRONIZE = 0x00100000;
    private const uint WAIT_OBJECT_0 = 0x00000000;

    static uint ResolvePidFromHwnd(long hwndVal) {
      IntPtr hwnd = new IntPtr(hwndVal);
      uint pid = 0;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == 0) return 0;
      // UWP apps are hosted by ApplicationFrameHost; look for inner CoreWindow to get real app PID.
      IntPtr core = FindWindowEx(hwnd, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
      if (core != IntPtr.Zero) {
        uint innerPid = 0;
        GetWindowThreadProcessId(core, out innerPid);
        if (innerPid != 0) pid = innerPid;
      }
      return pid;
    }

    [MTAThread]
    static int Main(string[] args) {
      uint pid = 0;
      uint parentPid = 0;
      long hwnd = 0;
      string mode = "include";
      int maxMs = 0; // optional test duration in ms

      for (int i = 0; i < args.Length; i++) {
        if (args[i] == "--pid" && i + 1 < args.Length) uint.TryParse(args[++i], out pid);
        else if (args[i] == "--parent-pid" && i + 1 < args.Length) uint.TryParse(args[++i], out parentPid);
        else if (args[i] == "--hwnd" && i + 1 < args.Length) long.TryParse(args[++i], out hwnd);
        else if (args[i] == "--mode" && i + 1 < args.Length) mode = args[++i].ToLowerInvariant();
        else if (args[i] == "--duration-ms" && i + 1 < args.Length) int.TryParse(args[++i], out maxMs);
      }

      if (pid == 0 && hwnd != 0) {
        pid = ResolvePidFromHwnd(hwnd);
      }
      if (pid == 0) {
        Console.Error.WriteLine("ERROR invalid-pid");
        return 2;
      }

      uint loopbackMode = mode == "exclude"
        ? PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
        : PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

      IntPtr hParent = IntPtr.Zero;
      if (parentPid > 0) {
        // Open parent process BEFORE ActivateAudioInterfaceAsync; report explicit error if handle cannot be opened.
        hParent = OpenProcess(SYNCHRONIZE, false, parentPid);
        if (hParent == IntPtr.Zero) {
          Console.Error.WriteLine("ERROR parent-open-failed");
          return 12;
        }
      }

      AUDIOCLIENT_ACTIVATION_PARAMS actParams = new AUDIOCLIENT_ACTIVATION_PARAMS();
      actParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
      actParams.ProcessLoopbackParams.TargetProcessId = pid;
      actParams.ProcessLoopbackParams.ProcessLoopbackMode = loopbackMode;

      int actSize = Marshal.SizeOf(typeof(AUDIOCLIENT_ACTIVATION_PARAMS));
      IntPtr actPtr = Marshal.AllocCoTaskMem(actSize);
      IntPtr wfxPtr = IntPtr.Zero;
      IntPtr hEvent = IntPtr.Zero;
      IAudioClient client = null;
      IAudioCaptureClient capture = null;

      try {
        Marshal.StructureToPtr(actParams, actPtr, false);
        PROPVARIANT pv = new PROPVARIANT();
        pv.vt = VT_BLOB;
        pv.blob.cbSize = (uint)actSize;
        pv.blob.pBlobData = actPtr;

        ActivationHandler handler = new ActivationHandler();
        IActivateAudioInterfaceAsyncOperation op;
        int hr = ActivateAudioInterfaceAsync(
          VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
          typeof(IAudioClient).GUID,
          ref pv,
          handler,
          out op
        );
        if (hr < 0) {
          Console.Error.WriteLine("ERROR activate-call-0x" + hr.ToString("X8"));
          return 3;
        }
        if (!handler.Done.Wait(5000)) {
          Console.Error.WriteLine("ERROR activate-timeout");
          return 4;
        }
        if (handler.Hr < 0 || handler.Client == null) {
          Console.Error.WriteLine("ERROR activate-result-0x" + handler.Hr.ToString("X8"));
          return 5;
        }
        client = handler.Client;

        WAVEFORMATEX wfx = new WAVEFORMATEX();
        wfx.wFormatTag = 1; // WAVE_FORMAT_PCM
        wfx.nChannels = 2;
        wfx.nSamplesPerSec = 48000;
        wfx.wBitsPerSample = 16;
        wfx.nBlockAlign = 4;
        wfx.nAvgBytesPerSec = 48000 * 4;
        wfx.cbSize = 0;

        wfxPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WAVEFORMATEX)));
        Marshal.StructureToPtr(wfx, wfxPtr, false);

        uint flags = AUDCLNT_STREAMFLAGS_LOOPBACK
          | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
          | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
          | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

        // 20ms buffer (200,000 * 100ns)
        hr = client.Initialize(0, flags, 200000, 0, wfxPtr, IntPtr.Zero);
        if (hr < 0) {
          // Retry without AUTOCONVERTPCM flags if OS rejects them on virtual device
          hr = client.Initialize(0, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 200000, 0, wfxPtr, IntPtr.Zero);
        }
        if (hr < 0) {
          Console.Error.WriteLine("ERROR init-0x" + hr.ToString("X8"));
          return 6;
        }

        hEvent = CreateEvent(IntPtr.Zero, false, false, null);
        if (hEvent == IntPtr.Zero) {
          Console.Error.WriteLine("ERROR create-event");
          return 7;
        }
        hr = client.SetEventHandle(hEvent);
        if (hr < 0) {
          Console.Error.WriteLine("ERROR set-event-0x" + hr.ToString("X8"));
          return 8;
        }

        object capObj;
        hr = client.GetService(typeof(IAudioCaptureClient).GUID, out capObj);
        if (hr < 0 || capObj == null) {
          Console.Error.WriteLine("ERROR get-capture-0x" + hr.ToString("X8"));
          return 9;
        }
        capture = capObj as IAudioCaptureClient;

        hr = client.Start();
        if (hr < 0) {
          Console.Error.WriteLine("ERROR start-0x" + hr.ToString("X8"));
          return 10;
        }

        Console.Error.WriteLine("READY pid=" + pid + " mode=" + mode + " rate=48000 ch=2 bits=16");
        Console.Error.Flush();

        Stream stdout = Console.OpenStandardOutput();
        byte[] buf = new byte[48000 * 4]; // up to 1s scratch
        byte[] silence = new byte[48000 * 4];
        Stopwatch sw = Stopwatch.StartNew();

        const int AUDCLNT_E_DEVICE_INVALIDATED = unchecked((int)0x88890004);
        var waitList = new System.Collections.Generic.List<IntPtr>();
        waitList.Add(hEvent);
        int parentIdx = -1;
        if (hParent != IntPtr.Zero) { parentIdx = waitList.Count; waitList.Add(hParent); }
        IntPtr[] waitHandles = waitList.ToArray();

        bool deviceInvalidated = false;
        while (true) {
          if (maxMs > 0 && sw.ElapsedMilliseconds >= maxMs) break;
          uint w = WaitForMultipleObjects((uint)waitHandles.Length, waitHandles, false, 50);
          if (w == 0xFFFFFFFFu || (parentIdx >= 0 && w == WAIT_OBJECT_0 + (uint)parentIdx)) break;
          uint packetFrames = 0;
          hr = capture.GetNextPacketSize(out packetFrames);
          if (hr < 0) {
            if (hr == AUDCLNT_E_DEVICE_INVALIDATED) deviceInvalidated = true;
            break;
          }

          while (packetFrames > 0) {
            IntPtr dataPtr;
            uint numFrames;
            uint bufFlags;
            ulong devPos;
            ulong qpcPos;
            hr = capture.GetBuffer(out dataPtr, out numFrames, out bufFlags, out devPos, out qpcPos);
            if (hr < 0) {
              if (hr == AUDCLNT_E_DEVICE_INVALIDATED) deviceInvalidated = true;
              break;
            }
            try {
              int byteCount = (int)(numFrames * 4);
              if (byteCount > 0) {
                if (byteCount > buf.Length) {
                  buf = new byte[byteCount];
                  silence = new byte[byteCount];
                }
                if ((bufFlags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == IntPtr.Zero) {
                  stdout.Write(silence, 0, byteCount);
                } else {
                  Marshal.Copy(dataPtr, buf, 0, byteCount);
                  stdout.Write(buf, 0, byteCount);
                }
              }
            } catch {
              capture.ReleaseBuffer(numFrames);
              return 0;
            }
            capture.ReleaseBuffer(numFrames);
            hr = capture.GetNextPacketSize(out packetFrames);
            if (hr < 0) {
              if (hr == AUDCLNT_E_DEVICE_INVALIDATED) deviceInvalidated = true;
              break;
            }
          }
          if (deviceInvalidated) break;
          try { stdout.Flush(); } catch { break; }
        }
        if (deviceInvalidated) {
          Console.Error.WriteLine("ERROR DEVICE_INVALIDATED");
          return 20;
        }
        return 0;
      } catch (Exception ex) {
        Console.Error.WriteLine("ERROR " + ex.Message);
        return 11;
      } finally {
        try { if (client != null) client.Stop(); } catch {}
        if (hParent != IntPtr.Zero) CloseHandle(hParent);
        if (hEvent != IntPtr.Zero) CloseHandle(hEvent);
        if (wfxPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(wfxPtr);
        if (actPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(actPtr);
      }
    }
  }
}
