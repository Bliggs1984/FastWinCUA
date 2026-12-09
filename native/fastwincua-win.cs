// FastWinCUA native Windows Win32 + UIAutomation worker.
// Compiles with stock Windows csc.exe (zero NuGet packages, zero startup tasks).
// Modes:
//   fastwincua-win.exe --launch-bg <exe> [args...]   One-shot SW_SHOWNOACTIVATE launch
//   fastwincua-win.exe --fg-trace                    Foreground-change tracer (test harness, JSON lines)
//   fastwincua-win.exe --selftest                    Effect-rule self-test on synthetic frames (exit 0 = pass)
//   fastwincua-win.exe                               Persistent JSON-line worker on stdin/stdout

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;

namespace FastWinCua
{
    internal static class Native
    {
        public const int SW_SHOWNOACTIVATE = 4;
        public const int SW_SHOWMINNOACTIVE = 7;
        public const int SW_RESTORE = 9;
        public const uint STARTF_USESHOWWINDOW = 0x00000001;
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public const uint PW_RENDERFULLCONTENT = 0x00000002;
        public const uint SRCCOPY = 0x00CC0020;
        public const uint CWP_SKIPINVISIBLE = 0x0001;
        public const uint GW_HWNDPREV = 3;
        public const uint GA_ROOT = 2;
        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_TRANSPARENT = 0x00000020;
        public const uint MF_DISABLED_OR_GRAYED = 0x0003;
        public const uint MF_BYPOSITION = 0x0400;
        public const uint WM_CLOSE = 0x0010;
        public const uint WM_KEYDOWN = 0x0100;
        public const uint WM_KEYUP = 0x0101;
        public const uint WM_CHAR = 0x0102;
        public const uint WM_COMMAND = 0x0111;
        public const uint WM_MOUSEMOVE = 0x0200;
        public const uint WM_LBUTTONDOWN = 0x0201;
        public const uint WM_LBUTTONUP = 0x0202;
        public const uint WM_LBUTTONDBLCLK = 0x0203;
        public const uint WM_RBUTTONDOWN = 0x0204;
        public const uint WM_RBUTTONUP = 0x0205;
        public const uint WM_MOUSEWHEEL = 0x020A;
        public const int MK_LBUTTON = 0x0001;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MONITORINFOEX
        {
            public int Size;
            public RECT Monitor, Work;
            public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO { public uint Size, Tick; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MSG
        {
            public IntPtr Hwnd;
            public uint Message;
            public UIntPtr WParam;
            public IntPtr LParam;
            public uint Time;
            public POINT Point;
            public uint Private;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct WINDOWPLACEMENT
        {
            public int length;
            public int flags;
            public int showCmd;
            public POINT ptMinPosition;
            public POINT ptMaxPosition;
            public RECT rcNormalPosition;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize;
            public int dwXCountChars, dwYCountChars;
            public int dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSE_ONLY_INPUT
        {
            public uint type;
            public MOUSEINPUT mi;
        }

        public const uint INPUT_MOUSE = 0;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;

        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, MOUSE_ONLY_INPUT[] inputs, int cbSize);
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int idx);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int maxCount);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromRect(ref RECT rect, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);
        [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hwnd, ref WINDOWPLACEMENT lpwndpl);
        [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hwnd, ref WINDOWPLACEMENT lpwndpl);
        [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr hwndInsertAfter, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hwnd, ref POINT pt);
        [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref POINT pt);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hwnd, POINT pt, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr menu, int position);
        [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr menu);
        [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr menu, int position);
        [DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr menu, uint position, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetMenuString(IntPtr menu, uint position, StringBuilder text, int capacity, uint flags);
        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("gdi32.dll")]
        public static extern bool BitBlt(IntPtr dest, int x, int y, int width, int height, IntPtr src, int srcX, int srcY, uint rop);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool IsChild(IntPtr parent, IntPtr child);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);
        [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint first, uint last, uint remove);
        [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
        public delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, IntPtr rect, IntPtr data);
        [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
        [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
        public const uint MONITOR_DEFAULTTONEAREST = 2;
        public const int WS_EX_TOPMOST = 0x00000008;

        public const byte VK_MENU = 0x12;
        public const uint KEYEVENTF_KEYUP = 0x0002;

        public static bool AnyModifierOrMouseHeld()
        {
            int[] vks = { 0x01, 0x02, 0x10, 0x11, 0x12, 0x5B, 0x5C }; // LButton, RButton, Shift, Ctrl, Alt, LWin, RWin
            foreach (int vk in vks)
                if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true;
            return false;
        }

        // During a burst stroke, LButton (0x01) is intentionally held by our SendInput; scan all other
        // mouse buttons and keyboard virtual keys (0x02..0xFE) so typing or right-clicking aborts immediately.
        public static bool AnyUserInterruptKeyHeld()
        {
            for (int vk = 0x02; vk <= 0xFE; vk++)
            {
                if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true;
            }
            return false;
        }

        public static uint? LastInputTick()
        {
            var info = new LASTINPUTINFO { Size = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
            return GetLastInputInfo(ref info) ? (uint?)info.Tick : null;
        }

        public static uint? IdleMs()
        {
            uint? tick = LastInputTick();
            return tick.HasValue ? (uint?)unchecked((uint)Environment.TickCount - tick.Value) : null;
        }

        // UWP apps (Calculator, Settings) live in an ApplicationFrameHost frame; the real app is its CoreWindow child.
        private static IntPtr UwpCoreWindow(IntPtr frame)
        {
            var cls = new StringBuilder(64);
            GetClassName(frame, cls, cls.Capacity);
            if (cls.ToString() != "ApplicationFrameWindow") return IntPtr.Zero;
            uint framePid;
            GetWindowThreadProcessId(frame, out framePid);
            IntPtr found = IntPtr.Zero;
            EnumChildWindows(frame, (h, l) =>
            {
                var c = new StringBuilder(64);
                GetClassName(h, c, c.Capacity);
                uint pid;
                GetWindowThreadProcessId(h, out pid);
                if (c.ToString() == "Windows.UI.Core.CoreWindow" && pid != framePid) { found = h; return false; }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static uint UwpAppPid(IntPtr frame)
        {
            IntPtr core = UwpCoreWindow(frame);
            uint pid = 0;
            if (core != IntPtr.Zero) GetWindowThreadProcessId(core, out pid);
            return pid;
        }

        public static uint UwpCoreWindowThreadId(IntPtr frame)
        {
            IntPtr core = UwpCoreWindow(frame);
            uint pid;
            return core == IntPtr.Zero ? 0 : GetWindowThreadProcessId(core, out pid);
        }
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

        // Desktop / taskbar windows. WM_CLOSE to Progman opens the Shut Down dialog, so these are never listed or closed.
        public static bool IsShellWindow(IntPtr hwnd)
        {
            var sb = new StringBuilder(64);
            GetClassName(hwnd, sb, sb.Capacity);
            string c = sb.ToString();
            return c == "Progman" || c == "WorkerW" || c == "Shell_TrayWnd" || c == "Shell_SecondaryTrayWnd";
        }
        [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint threadId, ref GUITHREADINFO info);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);
        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        public const int DWMWA_CLOAKED = 14;

        public static bool GetVisibleWindowRect(IntPtr hwnd, out RECT rect)
        {
            try
            {
                if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) == 0)
                    return true;
            }
            catch { }
            return GetWindowRect(hwnd, out rect);
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct GUITHREADINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
            public RECT rcCaret;
        }

        public static bool IsCloaked(IntPtr hwnd)
        {
            try
            {
                int v;
                return DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out v, sizeof(int)) == 0 && v != 0;
            }
            catch { return false; }
        }

        // Focused child of a (possibly background) top-level window's GUI thread, if it belongs to that window.
        public static IntPtr FocusedChildOf(IntPtr top)
        {
            uint pid;
            uint tid = GetWindowThreadProcessId(top, out pid);
            var gi = new GUITHREADINFO();
            gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
            if (tid != 0 && GetGUIThreadInfo(tid, ref gi) && gi.hwndFocus != IntPtr.Zero &&
                (gi.hwndFocus == top || IsChild(top, gi.hwndFocus)))
                return gi.hwndFocus;
            return IntPtr.Zero;
        }

        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageName(IntPtr hProcess, int flags, StringBuilder exeName, ref int size);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcess(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation
        );

        public static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            bool needsQuote = false;
            foreach (char c in arg)
            {
                if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
                {
                    needsQuote = true;
                    break;
                }
            }
            if (!needsQuote) return arg;
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        public static string GetExePath(uint pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                var sb = new StringBuilder(1024);
                int sz = sb.Capacity;
                return QueryFullProcessImageName(h, 0, sb, ref sz) ? sb.ToString() : "";
            }
            finally { CloseHandle(h); }
        }

        // --- Launch ownership (deepen-perf step 1): process creation proof on ONE clock (FILETIME). ---
        [DllImport("kernel32.dll")] public static extern void GetSystemTimeAsFileTime(out long fileTime);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", EntryPoint = "K32EnumProcesses", SetLastError = true)]
        public static extern bool EnumProcesses([Out] uint[] ids, uint cb, out uint needed);
        [DllImport("ole32.dll")]
        public static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint clsctx, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object obj);

        public static long NowFileTime()
        {
            long ft;
            GetSystemTimeAsFileTime(out ft);
            return ft;
        }

        // Creation time (FILETIME ticks) of a live process, or -1.
        public static long ProcessCreationFileTime(uint pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return -1;
            try
            {
                long c, e, k, u;
                return GetProcessTimes(h, out c, out e, out k, out u) ? c : -1;
            }
            finally { CloseHandle(h); }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_BASIC_INFORMATION
        {
            public IntPtr ExitStatus, PebBaseAddress, AffinityMask, BasePriority, UniqueProcessId, InheritedFromUniqueProcessId;
        }

        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr h, int infoClass, ref PROCESS_BASIC_INFORMATION pbi, int len, out int retLen);

        // Parent pid of a live process (the pid that created it; may since have exited or been reused), or -1.
        public static long ProcessParentPid(uint pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return -1;
            try
            {
                var pbi = new PROCESS_BASIC_INFORMATION();
                int ret;
                return NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) == 0 ? pbi.InheritedFromUniqueProcessId.ToInt64() : -1;
            }
            finally { CloseHandle(h); }
        }

        public static HashSet<uint> ProcessIdSnapshot()
        {
            uint[] buf = new uint[2048];
            for (int attempt = 0; attempt < 4; attempt++)
            {
                uint needed;
                if (!EnumProcesses(buf, (uint)(buf.Length * 4), out needed)) break;
                int n = (int)(needed / 4);
                if (n < buf.Length)
                {
                    var set = new HashSet<uint>();
                    for (int i = 0; i < n; i++) set.Add(buf[i]);
                    return set;
                }
                buf = new uint[buf.Length * 2];
            }
            return null;
        }

        // Foreground pid, resolved through ApplicationFrameHost to the hosted app for UWP frames.
        public static uint ResolvedWindowPid(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return 0;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            uint uwp = UwpAppPid(hwnd);
            return uwp != 0 ? uwp : pid;
        }
    }

    // IApplicationActivationManager (shobjidl.h). Launches packaged apps and returns the pid that handled it.
    [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IApplicationActivationManager
    {
        [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [MarshalAs(UnmanagedType.LPWStr)] string arguments, int options, out uint processId);
        [PreserveSig] int ActivateForFile([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, IntPtr itemArray, [MarshalAs(UnmanagedType.LPWStr)] string verb, out uint processId);
        [PreserveSig] int ActivateForProtocol([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, IntPtr itemArray, out uint processId);
    }

    // ONE long-lived dedicated STA thread creates the activation manager once, caches it and makes every call.
    // The command loop only hands it work and waits with a timeout (a call on the main thread could not time
    // itself out and would block every other command). A timed-out call is never replayed; its late result is
    // reported once on the next launch_bg (`late_activation`), and while it is still running, launches use
    // CreateProcess instead.
    internal static class AppActivator
    {
        private const int AO_NOERRORUI = 0x2; // 0x1 is AO_DESIGNMODE: UWP apps (Calculator) then fail with 0x80040904
        private const uint CLSCTX_INPROC_SERVER = 0x1;
        private const uint CLSCTX_LOCAL_SERVER = 0x4;
        private static readonly Guid ClsidActivationManager = new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C");
        private static readonly Guid IidActivationManager = new Guid("2e941141-7f97-4756-ba1d-9decde894a3d");

        private sealed class Job
        {
            public string Aumid, Args;
            public uint Pid;
            public int Hr;
            public string Error;
            public bool Abandoned;
            public readonly ManualResetEvent Done = new ManualResetEvent(false);
        }

        private static readonly BlockingCollection<Job> Queue = new BlockingCollection<Job>();
        private static readonly object Gate = new object();
        private static Thread _thread;
        private static volatile Job _inFlight;
        private static Dictionary<string, object> _late;

        public static bool Busy { get { return _inFlight != null; } }

        private static void EnsureThread()
        {
            lock (Gate)
            {
                if (_thread != null) return;
                _thread = new Thread(Loop) { IsBackground = true, Name = "fastwincua-activation" };
                _thread.SetApartmentState(ApartmentState.STA);
                _thread.Start();
            }
        }

        private static IApplicationActivationManager Create(out string error)
        {
            error = null;
            Guid clsid = ClsidActivationManager, iid = IidActivationManager;
            foreach (uint ctx in new[] { CLSCTX_LOCAL_SERVER, CLSCTX_INPROC_SERVER })
            {
                object o;
                int hr = Native.CoCreateInstance(ref clsid, IntPtr.Zero, ctx, ref iid, out o);
                if (hr >= 0 && o != null) return (IApplicationActivationManager)o;
                error = "CoCreateInstance 0x" + hr.ToString("X8");
            }
            return null;
        }

        private static void Loop()
        {
            IApplicationActivationManager mgr = null;
            string createError = null;
            foreach (var job in Queue.GetConsumingEnumerable())
            {
                try
                {
                    if (mgr == null) mgr = Create(out createError);
                    if (job.Aumid == null) continue; // warm-up: create the manager only
                    if (mgr == null) { job.Hr = unchecked((int)0x80004005); job.Error = "activation manager unavailable: " + createError; }
                    else
                    {
                        uint pid;
                        job.Hr = mgr.ActivateApplication(job.Aumid, job.Args ?? "", AO_NOERRORUI, out pid);
                        job.Pid = pid;
                    }
                }
                catch (Exception ex) { job.Hr = ex.HResult; job.Error = ex.Message; }
                finally
                {
                    lock (Gate)
                    {
                        if (job.Abandoned && job.Aumid != null)
                            _late = new Dictionary<string, object> { { "aumid", job.Aumid }, { "pid", (int)job.Pid }, { "hr", "0x" + job.Hr.ToString("X8") } };
                        if (_inFlight == job) _inFlight = null;
                    }
                    job.Done.Set();
                }
            }
        }

        public static void Warm()
        {
            EnsureThread();
            Queue.Add(new Job());
        }

        // false = timed out (never replayed; the job keeps running and is reported later as late_activation).
        public static bool Run(string aumid, string args, int timeoutMs, out uint pid, out int hr, out string error)
        {
            EnsureThread();
            var job = new Job { Aumid = aumid, Args = args };
            _inFlight = job;
            Queue.Add(job);
            bool done = job.Done.WaitOne(timeoutMs);
            lock (Gate)
            {
                if (!done && _inFlight == job) job.Abandoned = true;
                else done = true;
            }
            pid = job.Pid;
            hr = job.Hr;
            error = done ? job.Error : "activation timed out after " + timeoutMs + " ms";
            return done;
        }

        public static Dictionary<string, object> TakeLate()
        {
            lock (Gate)
            {
                var l = _late;
                _late = null;
                return l;
            }
        }
    }

    // App name / stub exe name -> packaged AUMID, built once on a background STA thread from shell:AppsFolder
    // (~400 ms for ~300 items, so it never runs on the command path). Lookup order:
    //   1. App Execution Alias: %LOCALAPPDATA%\Microsoft\WindowsApps\<PackageFamilyName>\<alias>.exe (mspaint, notepad, wt)
    //   2. exact display name (Paint, Notepad, Calculator)
    //   3. unique display-name prefix of at least 4 characters (calc -> Calculator)
    // Only packaged entries (PackageFamilyName!AppId) are kept; desktop apps keep the CreateProcess path.
    // Exes whose canvases only take real-mouse (burst) drags, learned from a background drag that changed no pixels
    // followed by a burst that did. One lower-case exe name per line. FASTWINCUA_BURST_ROUTES overrides the path (tests).
    internal static class BurstRoutes
    {
        private static readonly object Lock = new object();
        private static HashSet<string> _set;

        private static string DiskPath
        {
            get
            {
                string env = Environment.GetEnvironmentVariable("FASTWINCUA_BURST_ROUTES");
                if (!string.IsNullOrEmpty(env)) return env;
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".fastwincua", "burst-apps.txt");
            }
        }

        private static HashSet<string> Load()
        {
            if (_set != null) return _set;
            var s = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                string file = DiskPath;
                if (File.Exists(file))
                    foreach (string line in File.ReadAllLines(file))
                    {
                        string t = line.Trim().ToLowerInvariant();
                        if (t.Length > 0 && t.EndsWith(".exe")) s.Add(t);
                    }
            }
            catch { }
            _set = s;
            return s;
        }

        public static bool Has(string exe)
        {
            lock (Lock) return Load().Contains(exe);
        }

        public static void Add(string exe)
        {
            lock (Lock)
            {
                var s = Load();
                if (!s.Add(exe)) return;
                try
                {
                    string file = DiskPath;
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    File.AppendAllText(file, exe + "\n");
                }
                catch { }
            }
        }
    }

    internal static class AumidCache
    {
        private static readonly Regex PackagedAumid = new Regex(@"^[^\\/:!\s]+_[a-z0-9]{13}![^\\/:\s]+$", RegexOptions.IgnoreCase);
        private static int _started;
        private static readonly ManualResetEvent ReadyEvent = new ManualResetEvent(false);
        private static volatile Dictionary<string, string> _byName;   // lower display name -> aumid (null value = ambiguous)
        private static volatile Dictionary<string, string> _byAlias;  // lower alias (no .exe) -> aumid
        private static volatile string _error;
        public static int Count;
        public static double BuildMs;

        public static bool Ready { get { return _byName != null; } }
        public static string Error { get { return _error; } }

        // Last build, saved so a fresh worker resolves at once (the shell:AppsFolder walk takes ~420 ms).
        // A stale entry only costs a failed activation, which falls back to CreateProcess.
        private static string DiskPath
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".fastwincua", "aumid-cache.tsv"); }
        }

        private static void LoadFromDisk()
        {
            try
            {
                string file = DiskPath;
                if (!File.Exists(file)) return;
                var byName = new Dictionary<string, string>();
                var byAlias = new Dictionary<string, string>();
                foreach (string line in File.ReadAllLines(file))
                {
                    string[] f = line.Split('\t');
                    if (f.Length != 3 || f[1].Length == 0) continue;
                    string v = f[2].Length == 0 ? null : f[2];
                    if (v != null && !PackagedAumid.IsMatch(v)) continue;
                    if (f[0] == "N") byName[f[1]] = v;
                    else if (f[0] == "A") byAlias[f[1]] = v;
                }
                if (byName.Count == 0) return;
                Count = byName.Count;
                BuildMs = 0;
                _byAlias = byAlias;
                _byName = byName;
                ReadyEvent.Set();
            }
            catch { }
        }

        private static void SaveToDisk(Dictionary<string, string> byName, Dictionary<string, string> byAlias)
        {
            try
            {
                var sb = new StringBuilder();
                foreach (var kv in byName) sb.Append("N\t").Append(kv.Key).Append('\t').Append(kv.Value ?? "").Append('\n');
                foreach (var kv in byAlias) sb.Append("A\t").Append(kv.Key).Append('\t').Append(kv.Value ?? "").Append('\n');
                string file = DiskPath;
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                string tmp = file + "." + Process.GetCurrentProcess().Id + ".tmp";
                File.WriteAllText(tmp, sb.ToString());
                if (File.Exists(file)) File.Replace(tmp, file, null); else File.Move(tmp, file);
            }
            catch { }
        }

        public static void Start()
        {
            if (Interlocked.Exchange(ref _started, 1) == 1) return;
            LoadFromDisk(); // ~1 ms; the background build below then refreshes it
            var t = new Thread(Build) { IsBackground = true, Name = "fastwincua-aumid", Priority = ThreadPriority.BelowNormal };
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
        }

        public static bool WaitReady(int ms) { return ReadyEvent.WaitOne(Math.Max(0, ms)); }

        private static object Get(object o, string member)
        {
            return o.GetType().InvokeMember(member, System.Reflection.BindingFlags.GetProperty, null, o, null);
        }

        private static object Call(object o, string member, params object[] a)
        {
            return o.GetType().InvokeMember(member, System.Reflection.BindingFlags.InvokeMethod, null, o, a);
        }

        private static void Build()
        {
            var sw = Stopwatch.StartNew();
            var byName = new Dictionary<string, string>();
            var byPfn = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
            try
            {
                Type shellType = Type.GetTypeFromProgID("Shell.Application");
                object shell = Activator.CreateInstance(shellType);
                object folder = Call(shell, "NameSpace", "shell:AppsFolder");
                object items = Call(folder, "Items");
                int count = Convert.ToInt32(Get(items, "Count"));
                for (int i = 0; i < count; i++)
                {
                    object item = Call(items, "Item", i);
                    if (item == null) continue;
                    string name = Convert.ToString(Get(item, "Name") ?? "").Trim();
                    string path = Convert.ToString(Get(item, "Path") ?? "").Trim();
                    Marshal.ReleaseComObject(item);
                    if (name.Length == 0 || !PackagedAumid.IsMatch(path)) continue;
                    string key = name.ToLowerInvariant();
                    string existing;
                    if (byName.TryGetValue(key, out existing)) { if (existing != null && existing != path) byName[key] = null; }
                    else byName[key] = path;
                    string pfn = path.Substring(0, path.IndexOf('!'));
                    List<string> list;
                    if (!byPfn.TryGetValue(pfn, out list)) byPfn[pfn] = list = new List<string>();
                    if (!list.Contains(path)) list.Add(path);
                }
                Marshal.ReleaseComObject(items);
                Marshal.ReleaseComObject(folder);
                Marshal.ReleaseComObject(shell);
            }
            catch (Exception ex) { _error = ex.Message; }

            var byAlias = new Dictionary<string, string>();
            try
            {
                string apps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WindowsApps");
                if (Directory.Exists(apps))
                {
                    foreach (string dir in Directory.GetDirectories(apps))
                    {
                        List<string> aumids;
                        if (!byPfn.TryGetValue(Path.GetFileName(dir), out aumids) || aumids.Count == 0) continue;
                        string aumid = aumids.Count == 1 ? aumids[0] : aumids.Find(a => a.EndsWith("!App", StringComparison.OrdinalIgnoreCase));
                        if (aumid == null) continue;
                        foreach (string exe in Directory.GetFiles(dir, "*.exe"))
                        {
                            string alias = Path.GetFileNameWithoutExtension(exe).ToLowerInvariant();
                            string existing;
                            if (byAlias.TryGetValue(alias, out existing)) { if (existing != null && existing != aumid) byAlias[alias] = null; }
                            else byAlias[alias] = aumid;
                        }
                    }
                }
            }
            catch (Exception ex) { if (_error == null) _error = "aliases: " + ex.Message; }

            BuildMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1);
            if (byName.Count > 0 || _byName == null)
            {
                // A failed walk never replaces a good disk copy.
                Count = byName.Count;
                _byAlias = byAlias;
                _byName = byName;
                if (byName.Count > 0) SaveToDisk(byName, byAlias);
            }
            ReadyEvent.Set();
        }

        // why: "ok" | "cache_not_ready" | "no_aumid" | "path"
        public static string Resolve(string app, out string why)
        {
            why = "no_aumid";
            string key = (app ?? "").Trim();
            if (key.Length == 0) return null;
            if (key.IndexOf('\\') >= 0 || key.IndexOf('/') >= 0) { why = "path"; return null; }
            if (key.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) key = key.Substring(0, key.Length - 4);
            key = key.ToLowerInvariant();
            var byName = _byName;
            var byAlias = _byAlias;
            if (byName == null || byAlias == null) { why = "cache_not_ready"; return null; }
            string hit;
            if (byAlias.TryGetValue(key, out hit) && hit != null) { why = "ok"; return hit; }
            if (byName.TryGetValue(key, out hit) && hit != null) { why = "ok"; return hit; }
            if (key.Length >= 4)
            {
                string only = null;
                foreach (var kv in byName)
                {
                    if (kv.Value == null || !kv.Key.StartsWith(key, StringComparison.Ordinal)) continue;
                    if (only != null && only != kv.Value) return null; // ambiguous prefix
                    only = kv.Value;
                }
                if (only != null) { why = "ok"; return only; }
            }
            return null;
        }
    }

    internal sealed class SnapshotEntry
    {
        public string Id;
        public long Hwnd;
        public string Query;
        public Dictionary<int, AutomationElement> Elements = new Dictionary<int, AutomationElement>();
        public Dictionary<int, string> Lines = new Dictionary<int, string>();
    }

    internal sealed class WindowRows
    {
        public readonly Dictionary<string, int> RuntimeIdToRow = new Dictionary<string, int>();
        public int NextRowId;
    }

    internal sealed class TreeRow
    {
        public AutomationElement Element;
        public string Key;
        public string Indent;
        public string Text;
    }

    internal sealed class TreeRead
    {
        public readonly List<TreeRow> Rows = new List<TreeRow>();
        public readonly Dictionary<string, int> StructuralOccurrences = new Dictionary<string, int>();
        public int Walked;
        public bool Truncated;
    }

    internal sealed class ScreenshotMeta
    {
        public double Scale;
        public int ClientOffsetX;
        public int ClientOffsetY;
        public Native.RECT WindowRect; // window rect at capture time (screenshot coords are only valid while it holds)
    }

    internal sealed class MonitorDesc
    {
        public IntPtr Handle;
        public string Device;   // short form, e.g. "DISPLAY5"
        public Native.RECT Bounds, Work;
        public bool Primary;
        public double Scale;
    }

    // Downscaled grayscale window capture used for effect checks and wait_stable.
    internal sealed class PixelFrame
    {
        public byte[] Gray;
        public int Cols, Rows, Cell;
    }

    internal sealed class EffectProbe
    {
        public string Uia;      // null = UIA signature unavailable
        public string Windows;  // visible top-level windows of the process + title
        public PixelFrame Pix;  // null = capture unavailable
    }

    internal sealed class PixelDiff
    {
        public int Changed;
        public bool Large;
        public bool[] Map;
        public List<int[]> Boxes = new List<int[]>(); // cluster bboxes in cells: c0, r0, c1, r1
    }

    // Why a window may not receive real-mouse burst input / desktop BitBlt capture.
    internal sealed class GateResult
    {
        public string Code;   // occluded | off_monitor | not_visible | moved
        public string Reason;
        public MonitorDesc Monitor;
        public readonly List<Dictionary<string, object>> Covering = new List<Dictionary<string, object>>();
        public bool AnyTopmostCover, AnyNormalCover;
        public Dictionary<string, object> Suggest; // set_frame rect that would be clear, if one exists
    }

    internal sealed class UiaWorker
    {
        private readonly AutoResetEvent _ready = new AutoResetEvent(false);
        private Action _work;

        public UiaWorker()
        {
            var thread = new Thread(WorkLoop) { IsBackground = true };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        public void Submit(Action work)
        {
            _work = work;
            _ready.Set();
        }

        private void WorkLoop()
        {
            for (;;)
            {
                _ready.WaitOne();
                var work = _work;
                _work = null;
                work();
            }
        }
    }

    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
        private static readonly LinkedList<SnapshotEntry> Snapshots = new LinkedList<SnapshotEntry>();
        private static readonly Dictionary<string, SnapshotEntry> SnapshotById = new Dictionary<string, SnapshotEntry>();
        private static readonly Dictionary<long, SnapshotEntry> LatestByHwnd = new Dictionary<long, SnapshotEntry>();
        private static readonly Dictionary<long, WindowRows> RowsByHwnd = new Dictionary<long, WindowRows>();
        private static readonly ConcurrentDictionary<long, ScreenshotMeta> ScreenshotByHwnd = new ConcurrentDictionary<long, ScreenshotMeta>();
        private static int _snapSeq = 0;
        private static uint? _lastBurstInputTick = null;
        private static Native.POINT _lastBurstCursor;
        private static bool _hasLastBurstCursor = false;
        private static IntPtr _lastBurstFg = IntPtr.Zero;
        private const int MaxSnapshots = 16;
        private const int ActionTimeoutMs = 1500;
        private const int MaxUiaWorkers = 8;
        private static readonly ConcurrentQueue<UiaWorker> IdleUiaWorkers = new ConcurrentQueue<UiaWorker>();
        private static int _uiaWorkers;

        // Agent display (lib/agent-display.mjs passes these). Unset = no monitor assumptions at all.
        private static string AgentDevice;          // e.g. "DISPLAY5", or null
        private static Native.RECT? ParkFrame;      // exact frame for parked windows (physical px), or null

        private static void LoadAgentDisplay()
        {
            string dev = (Environment.GetEnvironmentVariable("FASTWINCUA_AGENT_DISPLAY") ?? "").Trim();
            if (dev.StartsWith(@"\\.\")) dev = dev.Substring(4);
            dev = dev.ToUpperInvariant();
            AgentDevice = Regex.IsMatch(dev, @"^DISPLAY\d+$") ? dev : null;

            ParkFrame = null;
            string fr = (Environment.GetEnvironmentVariable("FASTWINCUA_PARK_FRAME") ?? "").Trim();
            string[] parts = fr.Split(',');
            if (parts.Length == 4)
            {
                int x, y, w, h;
                if (int.TryParse(parts[0].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out x) &&
                    int.TryParse(parts[1].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out y) &&
                    int.TryParse(parts[2].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out w) &&
                    int.TryParse(parts[3].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out h) &&
                    w >= 200 && h >= 200)
                    ParkFrame = new Native.RECT { Left = x, Top = y, Right = x + w, Bottom = y + h };
            }
        }

        [STAThread]
        public static int Main(string[] args)
        {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = new UTF8Encoding(false);
            // Strip ELECTRON_RUN_AS_NODE (inherited from Electron hosts like T3 Code / VS Code) so launching
            // Electron desktop apps (Feishin, Slack, Notion, VS Code) boots their GUI instead of exiting as Node.
            Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);
            bool perMonitorAware = false;
            try { perMonitorAware = Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            if (!perMonitorAware) Native.SetProcessDPIAware();
            LoadAgentDisplay();

            if (args.Length >= 2 && args[0] == "--launch-bg") // cap: cli.--launch-bg
            {
                string exe = args[1];
                var extra = new List<string>();
                for (int i = 2; i < args.Length; i++) extra.Add(args[i]);
                var res = HandleLaunchBg(new Dictionary<string, object> { { "exe", exe }, { "args", extra } });
                Console.WriteLine(Json.Serialize(res));
                return (bool)res["ok"] ? 0 : 1;
            }

            if (args.Length >= 1 && args[0] == "--fg-trace") // cap: cli.--fg-trace
                return FgTrace.Run();

            if (args.Length >= 1 && args[0] == "--selftest") // cap: cli.--selftest
                return EffectSelfTest();

            // Long-lived worker (the MCP server passes this): build the AUMID cache and the activation manager
            // in the background now. One-shot helper spawns (the proxy's focus probes) skip it.
            if (Array.IndexOf(args, "--warm-aumid") >= 0)
            {
                AumidCache.Start();
                AppActivator.Warm();
            }

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                object id = null;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    if (req != null && req.ContainsKey("id")) id = req["id"];
                    string cmd = GetStr(req, "cmd", "");
                    var p = req != null && req.ContainsKey("params") && req["params"] is Dictionary<string, object>
                        ? (Dictionary<string, object>)req["params"]
                        : new Dictionary<string, object>();

                    var cmdSw = Stopwatch.StartNew();
                    PruneClosedWindows();
                    Dictionary<string, object> result;
                    switch (cmd) // caps-begin:cmd (build.ps1 lists these cases as capabilities)
                    {
                        case "ping":
                            result = new Dictionary<string, object>
                            {
                                { "ok", true }, { "pid", Process.GetCurrentProcess().Id },
                                { "source_hash", BuildInfo.SourceHash }, { "capabilities", BuildInfo.Capabilities }
                            };
                            break;
                        case "foreground":
                        {
                            IntPtr fgw = Native.GetForegroundWindow();
                            result = new Dictionary<string, object>
                            {
                                { "ok", true }, { "hwnd", fgw.ToInt64() }, { "pid", (int)Native.ResolvedWindowPid(fgw) }, { "idle_ms", Native.IdleMs() }
                            };
                            break;
                        }
                        case "resolve_aumid":
                            result = HandleResolveAumid(p);
                            break;
                        case "process_snapshot":
                            result = HandleProcessSnapshot();
                            break;
                        case "process_info":
                            result = HandleProcessInfo(p);
                            break;
                        case "restore_foreground":
                            result = HandleRestoreForeground(p);
                            break;
                        case "list_windows":
                            result = HandleListWindows(p);
                            break;
                        case "launch_bg":
                            result = HandleLaunchBg(p);
                            break;
                        case "set_frame":
                            result = HandleSetFrame(p);
                            break;
                        case "close_window":
                            result = HandleCloseWindow(p);
                            break;
                        case "get_tree":
                            result = HandleGetTree(p);
                            break;
                        case "act":
                            result = HandleAct(p);
                            break;
                        case "screenshot":
                            result = HandleScreenshot(p);
                            break;
                        default:
                            result = Err("Unknown cmd: " + cmd);
                            break;
                    } // caps-end
                    // cap: late_effect (act/screenshot/get_tree results carry a late no_change correction)
                    if ((cmd == "act" || cmd == "screenshot" || cmd == "get_tree") && result != null && GetLong(p, "hwnd", 0) != 0)
                    {
                        var lateEffect = TakeLateEffect(GetLong(p, "hwnd", 0));
                        if (lateEffect != null) result["late_effect"] = lateEffect;
                    }
                    AddT(result, "worker", cmdSw.Elapsed.TotalMilliseconds);
                    Console.WriteLine(Json.Serialize(new Dictionary<string, object> { { "id", id }, { "result", result } }));
                }
                catch (Exception ex)
                {
                    Console.WriteLine(Json.Serialize(new Dictionary<string, object>
                    {
                        { "id", id },
                        { "result", Err(ex.Message) }
                    }));
                }
            }
            return 0;
        }

        // Phase timings (ms, 0.01 resolution) under a hidden "_t" key. The JS client strips "_t" from every
        // result before it reaches an agent and writes it to the perf log, so it never costs response bytes.
        private static void AddT(Dictionary<string, object> result, string key, double ms)
        {
            if (result == null) return;
            Dictionary<string, object> t;
            object existing;
            if (result.TryGetValue("_t", out existing) && existing is Dictionary<string, object>) t = (Dictionary<string, object>)existing;
            else { t = new Dictionary<string, object>(); result["_t"] = t; }
            t[key] = Math.Round(ms, 2);
        }

        private static Dictionary<string, object> Err(string msg)
        {
            return new Dictionary<string, object> { { "ok", false }, { "error", msg } };
        }

        private static Dictionary<string, object> ErrCode(string code, string msg)
        {
            var d = Err(msg);
            d["code"] = code;
            return d;
        }

        private static bool HasNum(Dictionary<string, object> d, string k)
        {
            return d != null && d.ContainsKey(k) && d[k] != null;
        }

        private static Dictionary<string, object> RectDict(Native.RECT r)
        {
            return new Dictionary<string, object>
            {
                { "x", r.Left }, { "y", r.Top }, { "width", r.Right - r.Left }, { "height", r.Bottom - r.Top }
            };
        }

        private static bool RectContains(Native.RECT outer, Native.RECT inner)
        {
            return inner.Left >= outer.Left && inner.Top >= outer.Top && inner.Right <= outer.Right && inner.Bottom <= outer.Bottom;
        }

        private static bool RectsOverlap(Native.RECT a, Native.RECT b)
        {
            return Math.Max(a.Left, b.Left) < Math.Min(a.Right, b.Right) && Math.Max(a.Top, b.Top) < Math.Min(a.Bottom, b.Bottom);
        }

        // ---- Monitors ----

        private static MonitorDesc DescribeMonitor(IntPtr hmon)
        {
            if (hmon == IntPtr.Zero) return null;
            var info = new Native.MONITORINFOEX { Size = Marshal.SizeOf(typeof(Native.MONITORINFOEX)) };
            if (!Native.GetMonitorInfo(hmon, ref info)) return null;
            string dev = info.Device ?? "";
            if (dev.StartsWith(@"\\.\")) dev = dev.Substring(4);
            double scale = 1.0;
            try
            {
                uint dx, dy;
                if (Native.GetDpiForMonitor(hmon, 0, out dx, out dy) == 0 && dx > 0) scale = Math.Round(dx / 96.0, 3);
            }
            catch { }
            return new MonitorDesc
            {
                Handle = hmon, Device = dev, Bounds = info.Monitor, Work = info.Work, Primary = (info.Flags & 1) != 0, Scale = scale
            };
        }

        private static List<MonitorDesc> AllMonitors()
        {
            var list = new List<MonitorDesc>();
            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (h, dc, r, d) =>
            {
                var m = DescribeMonitor(h);
                if (m != null) list.Add(m);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        // The configured agent monitor, or null when none is configured or it is not connected.
        private static MonitorDesc AgentMonitor()
        {
            if (AgentDevice == null) return null;
            foreach (var m in AllMonitors())
                if (string.Equals(m.Device, AgentDevice, StringComparison.OrdinalIgnoreCase)) return m;
            return null;
        }

        private static MonitorDesc MonitorOfRect(Native.RECT r)
        {
            return DescribeMonitor(Native.MonitorFromRect(ref r, Native.MONITOR_DEFAULTTONEAREST));
        }

        private static List<Dictionary<string, object>> MonitorList()
        {
            var outList = new List<Dictionary<string, object>>();
            foreach (var m in AllMonitors())
            {
                outList.Add(new Dictionary<string, object>
                {
                    { "device", m.Device }, { "bounds", RectDict(m.Bounds) }, { "work_area", RectDict(m.Work) },
                    { "scale", m.Scale }, { "primary", m.Primary },
                    { "agent", AgentDevice != null && string.Equals(m.Device, AgentDevice, StringComparison.OrdinalIgnoreCase) }
                });
            }
            return outList;
        }

        // Where parked windows go: the park frame, else the agent monitor's work area.
        private static string TryParkArea(out Native.RECT area)
        {
            area = new Native.RECT();
            if (ParkFrame.HasValue)
            {
                area = ParkFrame.Value;
                foreach (var m in AllMonitors())
                    if (RectsOverlap(m.Bounds, area)) return null;
                return "the configured park frame is not on any connected monitor";
            }
            if (AgentDevice != null)
            {
                var m = AgentMonitor();
                if (m == null) return "agent monitor " + AgentDevice + " is not connected";
                area = m.Work;
                return null;
            }
            return "no park frame or agent monitor is configured";
        }

        private static string ExeNameOf(IntPtr hwnd)
        {
            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            uint uwp = Native.UwpAppPid(hwnd);
            if (uwp != 0) pid = uwp;
            string path = Native.GetExePath(pid);
            return string.IsNullOrEmpty(path) ? "" : Path.GetFileName(path);
        }

        private static string TitleOf(IntPtr hwnd)
        {
            var sb = new StringBuilder(256);
            Native.GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static bool IsTopmost(IntPtr hwnd)
        {
            return (Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE) & Native.WS_EX_TOPMOST) != 0;
        }

        private static Dictionary<string, object> NotResponding(IntPtr hwnd, string action)
        {
            var d = ErrCode("app_not_responding",
                "app_not_responding: " + ExeNameOf(hwnd) + " window " + hwnd.ToInt64() + " ('" + TitleOf(hwnd) +
                "') is not responding (Windows reports it hung), so " + action +
                " was not sent. Wait for it with a wait_stable step (it waits through hangs) or try again later.");
            d["responding"] = false;
            return d;
        }

        private static string GetStr(Dictionary<string, object> d, string k, string defVal)
        {
            if (d == null || !d.ContainsKey(k) || d[k] == null) return defVal;
            return Convert.ToString(d[k]);
        }

        private static int GetInt(Dictionary<string, object> d, string k, int defVal)
        {
            if (d == null || !d.ContainsKey(k) || d[k] == null) return defVal;
            try { return Convert.ToInt32(d[k]); } catch { return defVal; }
        }

        private static long GetLong(Dictionary<string, object> d, string k, long defVal)
        {
            if (d == null || !d.ContainsKey(k) || d[k] == null) return defVal;
            try { return Convert.ToInt64(d[k]); } catch { return defVal; }
        }

        private static bool GetBool(Dictionary<string, object> d, string k, bool defVal)
        {
            if (d == null || !d.ContainsKey(k) || d[k] == null) return defVal;
            try { return Convert.ToBoolean(d[k]); } catch { return defVal; }
        }

        private static Dictionary<string, object> HandleListWindows(Dictionary<string, object> p)
        {
            string appFilter = GetStr(p, "app", "").Trim().ToLowerInvariant();
            bool includeMinimized = GetBool(p, "include_minimized", true);
            long pidFilter = GetLong(p, "pid", 0);
            if (p.ContainsKey("pid") && pidFilter <= 0) return Err("pid filter must be a positive integer");
            IntPtr fg = Native.GetForegroundWindow();

            var list = new List<Dictionary<string, object>>();
            Native.EnumWindows((hwnd, lParam) =>
            {
                if (!Native.IsWindowVisible(hwnd)) return true;
                int len = Native.GetWindowTextLength(hwnd);
                if (len <= 0) return true;
                var titleSb = new StringBuilder(len + 1);
                Native.GetWindowText(hwnd, titleSb, titleSb.Capacity);
                string title = titleSb.ToString();
                if (string.IsNullOrWhiteSpace(title)) return true;
                if (Native.IsCloaked(hwnd)) return true; // suspended UWP / other-desktop windows
                if (Native.IsShellWindow(hwnd)) return true; // desktop + taskbar are never targets

                uint pid;
                Native.GetWindowThreadProcessId(hwnd, out pid);
                uint uwpPid = Native.UwpAppPid(hwnd);
                if (uwpPid != 0) pid = uwpPid; // report the real app (e.g. CalculatorApp.exe), not ApplicationFrameHost
                if (pidFilter > 0 && pid != (uint)pidFilter) return true;

                bool minimized = Native.IsIconic(hwnd);
                if (minimized && !includeMinimized) return true;

                string exePath = Native.GetExePath(pid);
                string exeName = string.IsNullOrEmpty(exePath) ? "" : Path.GetFileName(exePath);
                string matchKind = "";
                if (!string.IsNullOrEmpty(appFilter))
                {
                    if (exeName.ToLowerInvariant().Contains(appFilter)) matchKind = "exe";
                    else if (title.ToLowerInvariant().Contains(appFilter)) matchKind = "title";
                    else return true;
                }

                Native.RECT rc;
                Native.GetWindowRect(hwnd, out rc);
                int w = rc.Right - rc.Left;
                int h = rc.Bottom - rc.Top;
                if (!minimized && (w < 40 || h < 40)) return true;

                bool maximized = Native.IsZoomed(hwnd);
                // Real monitor device (MonitorFromWindow = the monitor holding most of the window).
                string monitor = "minimized";
                if (!minimized)
                {
                    var mon = DescribeMonitor(Native.MonitorFromWindow(hwnd, Native.MONITOR_DEFAULTTONEAREST));
                    monitor = mon != null ? mon.Device : "";
                }

                list.Add(new Dictionary<string, object>
                {
                    { "hwnd", hwnd.ToInt64() },
                    { "pid", (int)pid },
                    { "exe", exeName },
                    { "exe_path", exePath },
                    { "title", title },
                    { "match", matchKind },
                    { "uwp", uwpPid != 0 },
                    { "minimized", minimized },
                    { "maximized", maximized },
                    { "foreground", hwnd == fg },
                    { "responding", !Native.IsHungAppWindow(hwnd) },
                    { "monitor", monitor },
                    { "bounds", new Dictionary<string, object> { { "x", rc.Left }, { "y", rc.Top }, { "width", w }, { "height", h } } }
                });
                return true;
            }, IntPtr.Zero);

            // Exe-name matches first (stable sort keeps z-order within each group).
            var exeFirst = new List<Dictionary<string, object>>();
            foreach (var d in list) if ((string)d["match"] == "exe") exeFirst.Add(d);
            foreach (var d in list) if ((string)d["match"] != "exe") exeFirst.Add(d);
            var res = new Dictionary<string, object> { { "ok", true }, { "windows", exeFirst }, { "count", exeFirst.Count } };
            if (GetBool(p, "include_monitors", true))
            {
                res["monitors"] = MonitorList();
                res["agent_display"] = AgentDevice;
            }
            return res;
        }

        // Read-only: maps an app name to its packaged AUMID (no launch). wait_ms waits for the cache build.
        private static Dictionary<string, object> HandleResolveAumid(Dictionary<string, object> p)
        {
            AumidCache.Start();
            int waitMs = Math.Min(10000, Math.Max(0, GetInt(p, "wait_ms", 0)));
            if (waitMs > 0) AumidCache.WaitReady(waitMs);
            string why;
            string aumid = AumidCache.Resolve(GetStr(p, "app", ""), out why);
            var r = new Dictionary<string, object>
            {
                { "ok", true }, { "ready", AumidCache.Ready }, { "aumid", aumid }, { "why", why },
                { "count", AumidCache.Count }, { "build_ms", AumidCache.BuildMs }
            };
            if (AumidCache.Error != null) r["cache_error"] = AumidCache.Error;
            return r;
        }

        // FILETIME / 10000 (ms since 1601) keeps the value exact in a JS double.
        private static long FtMs(long ft) { return ft / 10000; }

        private static Dictionary<string, object> HandleProcessSnapshot()
        {
            long now = Native.NowFileTime();
            var pids = Native.ProcessIdSnapshot();
            if (pids == null) return Err("EnumProcesses failed");
            var list = new List<int>(pids.Count);
            foreach (uint id in pids) list.Add((int)id);
            return new Dictionary<string, object> { { "ok", true }, { "now_ft_ms", FtMs(now) }, { "pids", list } };
        }

        private static Dictionary<string, object> HandleProcessInfo(Dictionary<string, object> p)
        {
            long pid = GetLong(p, "pid", 0);
            if (pid <= 0) return Err("process_info requires pid");
            long created = Native.ProcessCreationFileTime((uint)pid);
            var r = new Dictionary<string, object> { { "ok", true }, { "exists", created > 0 } };
            if (created > 0)
            {
                r["created_ft_ms"] = FtMs(created);
                r["parent_pid"] = Native.ProcessParentPid((uint)pid);
            }
            return r;
        }

        private static string JoinArgs(Dictionary<string, object> p)
        {
            var sb = new StringBuilder();
            if (p.ContainsKey("args") && p["args"] is System.Collections.IEnumerable && !(p["args"] is string))
            {
                foreach (object a in (System.Collections.IEnumerable)p["args"])
                {
                    if (sb.Length > 0) sb.Append(' ');
                    sb.Append(Native.QuoteArg(Convert.ToString(a)));
                }
            }
            return sb.ToString();
        }

        // FASTWINCUA_ACTIVATION=off keeps every app on CreateProcess; a comma list (e.g. "notepad,calc") keeps those apps.
        private static bool ActivationDisabledFor(string app)
        {
            string v = (Environment.GetEnvironmentVariable("FASTWINCUA_ACTIVATION") ?? "").Trim().ToLowerInvariant();
            if (v.Length == 0 || v == "on") return false;
            if (v == "off" || v == "0") return true;
            string key = (app ?? "").Trim().ToLowerInvariant();
            if (key.EndsWith(".exe")) key = key.Substring(0, key.Length - 4);
            foreach (string part in v.Split(',')) if (part.Trim() == key) return true;
            return false;
        }

        // launch_bg: packaged apps (when `app` resolves to an AUMID and no explicit exe path was given) launch through
        // IApplicationActivationManager; everything else through CreateProcess + SW_SHOWNOACTIVATE.
        // Result: pid, method ("activate" | "create_process"), call_start_ft_ms. For activation also aumid,
        // created_by_call = pid absent from a process snapshot taken just before the call AND process creation
        // time >= call start (both GetSystemTimeAsFileTime / GetProcessTimes FILETIME). The process handle is not
        // held (pid reuse inside one win_open is not a realistic risk); the JS side uses the pid only during the open.
        private static Dictionary<string, object> HandleLaunchBg(Dictionary<string, object> p)
        {
            string app = GetStr(p, "app", "");
            Dictionary<string, object> late = AppActivator.TakeLate();
            string activationNote = null;
            if (!string.IsNullOrWhiteSpace(app) && !ActivationDisabledFor(app))
            {
                string why;
                string aumid = AumidCache.Resolve(app, out why);
                if (aumid == null && why == "cache_not_ready")
                {
                    // First run on this machine only (no disk copy yet): an unproven launch costs more than the wait.
                    AumidCache.Start();
                    if (AumidCache.WaitReady(700)) aumid = AumidCache.Resolve(app, out why);
                }
                if (aumid == null) activationNote = why;
                else if (AppActivator.Busy) activationNote = "activation_busy";
                else
                {
                    HashSet<uint> pre = Native.ProcessIdSnapshot();
                    long startFt = Native.NowFileTime();
                    uint apid;
                    int hr;
                    string aerr;
                    bool finished = AppActivator.Run(aumid, JoinArgs(p), 5000, out apid, out hr, out aerr);
                    if (!finished)
                    {
                        var to = ErrCode("activation_timeout", "Activation of " + aumid + " did not return within 5 s (not retried; any window it opens later is not owned).");
                        to["method"] = "activate";
                        to["aumid"] = aumid;
                        to["call_start_ft_ms"] = FtMs(startFt);
                        if (late != null) to["late_activation"] = late;
                        return to;
                    }
                    if (hr >= 0 && apid != 0)
                    {
                        long created = Native.ProcessCreationFileTime(apid);
                        bool createdByCall = pre != null && !pre.Contains(apid) && created > 0 && created >= startFt;
                        var ar = new Dictionary<string, object>
                        {
                            { "ok", true }, { "pid", (int)apid }, { "method", "activate" }, { "aumid", aumid },
                            { "created_by_call", createdByCall }, { "call_start_ft_ms", FtMs(startFt) }
                        };
                        if (created > 0) ar["created_ft_ms"] = FtMs(created);
                        if (late != null) ar["late_activation"] = late;
                        return ar;
                    }
                    activationNote = "activation_failed 0x" + hr.ToString("X8") + (aerr != null ? ": " + aerr : "");
                }
            }
            var cr = HandleCreateProcess(p);
            if ((bool)cr["ok"])
            {
                if (activationNote != null && activationNote != "no_aumid" && activationNote != "path") cr["activation_skipped"] = activationNote;
                if (late != null) cr["late_activation"] = late;
            }
            return cr;
        }

        private static Dictionary<string, object> HandleCreateProcess(Dictionary<string, object> p)
        {
            string exe = GetStr(p, "exe", "");
            if (string.IsNullOrWhiteSpace(exe)) return Err("launch_bg requires exe");
            string workingDir = GetStr(p, "working_dir", null);
            if (string.IsNullOrWhiteSpace(workingDir) && File.Exists(exe))
            {
                try { workingDir = Path.GetDirectoryName(exe); } catch { }
            }
            bool startMinimized = GetBool(p, "start_minimized", false);

            var cmdLine = new StringBuilder();
            cmdLine.Append(Native.QuoteArg(exe));
            if (p.ContainsKey("args") && p["args"] is System.Collections.IEnumerable && !(p["args"] is string))
            {
                foreach (object a in (System.Collections.IEnumerable)p["args"])
                {
                    cmdLine.Append(' ');
                    cmdLine.Append(Native.QuoteArg(Convert.ToString(a)));
                }
            }

            var si = new Native.STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
            si.dwFlags = Native.STARTF_USESHOWWINDOW;
            si.wShowWindow = (short)(startMinimized ? Native.SW_SHOWMINNOACTIVE : Native.SW_SHOWNOACTIVATE);

            Native.PROCESS_INFORMATION pi;
            long startFt = Native.NowFileTime();
            bool ok = Native.CreateProcess(
                File.Exists(exe) ? exe : null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                0,
                IntPtr.Zero,
                string.IsNullOrWhiteSpace(workingDir) ? null : workingDir,
                ref si,
                out pi
            );
            if (!ok)
            {
                int err = Marshal.GetLastWin32Error();
                return Err("CreateProcess failed with Win32 error " + err);
            }
            Native.CloseHandle(pi.hThread);
            Native.CloseHandle(pi.hProcess);
            return new Dictionary<string, object>
            {
                { "ok", true }, { "pid", (int)pi.dwProcessId }, { "method", "create_process" }, { "call_start_ft_ms", FtMs(startFt) }
            };
        }

        private static Dictionary<string, object> HandleSetFrame(Dictionary<string, object> p)
        {
            long hwndVal = GetLong(p, "hwnd", 0);
            if (hwndVal == 0) return Err("set_frame requires hwnd");
            IntPtr hwnd = new IntPtr(hwndVal);
            if (!Native.IsWindow(hwnd)) return Err("Invalid or closed hwnd");
            // A synchronous SetWindowPos on a hung window would block this worker until it is restarted.
            if (Native.IsHungAppWindow(hwnd)) return NotResponding(hwnd, "set_frame");

            Native.RECT cur;
            if (!Native.GetWindowRect(hwnd, out cur)) return Err("Cannot read window bounds");
            bool anyCoord = HasNum(p, "x") || HasNum(p, "y") || HasNum(p, "width") || HasNum(p, "height");
            int x, y, w, h;
            if (GetBool(p, "park", false) || !anyCoord)
            {
                // No explicit frame: use the machine's park frame / agent monitor. Never assume a monitor.
                Native.RECT area;
                string why = TryParkArea(out area);
                if (why != null)
                    return Err("set_frame needs explicit x, y, width and height (" + why + "). Monitors: see win_list `monitors`.");
                int aw0 = area.Right - area.Left, ah0 = area.Bottom - area.Top;
                if (GetBool(p, "keep_size", false))
                {
                    // Keep the window's own size (dialogs, splash screens): centre it, a third of the way down.
                    w = Math.Min(aw0, Math.Max(1, cur.Right - cur.Left));
                    h = Math.Min(ah0, Math.Max(1, cur.Bottom - cur.Top));
                    x = area.Left + Math.Max(0, (aw0 - w) / 2);
                    y = area.Top + Math.Max(0, (ah0 - h) / 3);
                }
                else
                {
                    x = area.Left; y = area.Top; w = aw0; h = ah0;
                }
            }
            else
            {
                // Missing fields keep the window's current value.
                x = GetInt(p, "x", cur.Left);
                y = GetInt(p, "y", cur.Top);
                w = GetInt(p, "width", cur.Right - cur.Left);
                h = GetInt(p, "height", cur.Bottom - cur.Top);
            }
            if (w < 1 || h < 1) return Err("set_frame width and height must be positive");
            bool restoreIfMax = GetBool(p, "restore_if_maximized", true);
            var target = new Native.RECT { Left = x, Top = y, Right = x + w, Bottom = y + h };
            var srcMon = MonitorOfRect(cur);
            var dstMon = MonitorOfRect(target);
            bool crossDpi = srcMon != null && dstMon != null && Math.Abs(srcMon.Scale - dstMon.Scale) > 0.001;

            if (restoreIfMax && (Native.IsZoomed(hwnd) || Native.IsIconic(hwnd)))
            {
                // Restore directly into target bounds via SetWindowPlacement with SW_SHOWNOACTIVATE (zero focus steal).
                var wp = new Native.WINDOWPLACEMENT();
                wp.length = Marshal.SizeOf(typeof(Native.WINDOWPLACEMENT));
                if (Native.GetWindowPlacement(hwnd, ref wp))
                {
                    wp.showCmd = Native.SW_SHOWNOACTIVATE;
                    wp.rcNormalPosition = new Native.RECT { Left = x, Top = y, Right = x + w, Bottom = y + h };
                    Native.SetWindowPlacement(hwnd, ref wp);
                }
                else
                {
                    Native.ShowWindowAsync(hwnd, Native.SW_SHOWNOACTIVATE);
                }
            }

            const uint flags = Native.SWP_NOZORDER | Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW;
            Native.SetWindowPos(hwnd, IntPtr.Zero, x, y, w, h, flags);
            // Per-monitor-DPI apps (Electron/Chromium, WinUI) rescale themselves on WM_DPICHANGED after crossing
            // to a monitor with another scale, sometimes asynchronously. Read back, and re-apply (max 2 retries).
            Native.RECT after;
            int retries = 0;
            for (;;)
            {
                Native.GetWindowRect(hwnd, out after);
                bool match = FrameMatches(after, target);
                if (!match && retries < 2 && Native.IsWindow(hwnd) && !Native.IsIconic(hwnd))
                {
                    retries++;
                    Thread.Sleep(30);
                    Native.SetWindowPos(hwnd, IntPtr.Zero, x, y, w, h, flags);
                    continue;
                }
                if (match && crossDpi)
                {
                    // Watch briefly for a late (async) rescale; exit as soon as one shows up.
                    bool late = false;
                    for (int waited = 0; waited < 120 && !late; waited += 20)
                    {
                        Thread.Sleep(20);
                        Native.GetWindowRect(hwnd, out after);
                        late = !FrameMatches(after, target);
                    }
                    if (late && retries < 2) { retries++; Native.SetWindowPos(hwnd, IntPtr.Zero, x, y, w, h, flags); crossDpi = false; Thread.Sleep(40); continue; }
                }
                break;
            }
            int aw = after.Right - after.Left;
            int ah = after.Bottom - after.Top;
            Native.RECT vis;
            if (!Native.GetVisibleWindowRect(hwnd, out vis)) vis = after;
            var landed = DescribeMonitor(Native.MonitorFromWindow(hwnd, Native.MONITOR_DEFAULTTONEAREST));
            bool onTarget = landed != null && dstMon != null && landed.Device == dstMon.Device;
            bool matched = FrameMatches(after, target);

            var res = new Dictionary<string, object>
            {
                { "ok", onTarget && !Native.IsIconic(hwnd) },
                { "hwnd", hwndVal },
                { "maximized", Native.IsZoomed(hwnd) },
                { "minimized", Native.IsIconic(hwnd) },
                { "requested", RectDict(target) },
                { "bounds", new Dictionary<string, object> { { "x", after.Left }, { "y", after.Top }, { "width", aw }, { "height", ah } } },
                { "visible_bounds", RectDict(vis) },
                { "matched", matched },
                { "dpi_adjusted", retries > 0 && matched },
                { "monitor", landed != null ? landed.Device : null }
            };
            if (retries > 0) res["retries"] = retries;
            if (!matched)
                res["warning"] = "Window settled at " + aw + "x" + ah + " instead of " + w + "x" + h +
                    " (app minimum/maximum size or DPI rescale)";
            return res;
        }

        private static bool FrameMatches(Native.RECT a, Native.RECT b)
        {
            return Math.Abs(a.Left - b.Left) <= 2 && Math.Abs(a.Top - b.Top) <= 2 &&
                Math.Abs((a.Right - a.Left) - (b.Right - b.Left)) <= 2 && Math.Abs((a.Bottom - a.Top) - (b.Bottom - b.Top)) <= 2;
        }

        // Give keyboard focus back to the user's previous window after a launched app activated itself.
        // Only called when the current foreground window is one this tool just launched.
        private static Dictionary<string, object> HandleRestoreForeground(Dictionary<string, object> p)
        {
            IntPtr prev = new IntPtr(GetLong(p, "hwnd", 0));
            long expected = GetLong(p, "expected", 0);
            int minIdleMs = Math.Max(0, GetInt(p, "min_idle_ms", 0));
            if (prev == IntPtr.Zero || !Native.IsWindow(prev)) return Err("restore_foreground needs a live hwnd");
            IntPtr now = Native.GetForegroundWindow();
            var blocked = RestoreIfUserActive(minIdleMs);
            if (blocked != null) return blocked;
            if (now == prev) return new Dictionary<string, object> { { "ok", true }, { "restored", true } };
            // Only take focus back from the window the tool just opened; if the user has moved on, leave it.
            if (expected != 0 && now.ToInt64() != expected)
                return RestoreSkipped("foreground is no longer the launched window");
            uint pidNow, pidPrev;
            uint tidNow = Native.GetWindowThreadProcessId(now, out pidNow);
            uint tidPrev = Native.GetWindowThreadProcessId(prev, out pidPrev);
            uint tidCore = Native.UwpCoreWindowThreadId(now);
            uint tidMe = Native.GetCurrentThreadId();
            Native.MSG msg;
            Native.PeekMessage(out msg, IntPtr.Zero, 0, 0, 0); // AttachThreadInput requires a message queue.
            string method = "attach";
            bool a1 = tidNow != 0 && tidNow != tidMe && Native.AttachThreadInput(tidMe, tidNow, true);
            bool a2 = tidPrev != 0 && tidPrev != tidMe && tidPrev != tidNow && Native.AttachThreadInput(tidMe, tidPrev, true);
            bool a3 = tidCore != 0 && tidCore != tidMe && tidCore != tidNow && tidCore != tidPrev &&
                Native.AttachThreadInput(tidMe, tidCore, true);
            try
            {
                if (Native.GetForegroundWindow() != now)
                    return RestoreSkipped("foreground is no longer the launched window");
                blocked = RestoreIfUserActive(minIdleMs);
                if (blocked != null) return blocked;
                Native.SetForegroundWindow(prev);
                IntPtr foreground = Native.GetForegroundWindow();
                if (foreground != prev)
                {
                    if (foreground != now) return RestoreSkipped("foreground is no longer the launched window");
                    blocked = RestoreIfUserActive(minIdleMs);
                    if (blocked != null) return blocked;
                    method = "switch_to";
                    Native.SwitchToThisWindow(prev, true);
                    foreground = Native.GetForegroundWindow();
                }
                if (foreground != prev && foreground == now)
                {
                    // UWP AppContainer frames (Calculator, Settings) block AttachThreadInput and SwitchToThisWindow.
                    // Only unlock SetForegroundWindow with a lone Alt tap when the user is demonstrably idle
                    // (>= 250ms) and no modifier/mouse button is physically held, so it can never collide with typing.
                    uint? idleNow = Native.IdleMs();
                    if (!GetBool(p, "no_alt", false) &&
                        idleNow.HasValue && idleNow.Value >= Math.Max(250u, (uint)minIdleMs) && !Native.AnyModifierOrMouseHeld())
                    {
                        method = "alt_unlock_idle";
                        Native.keybd_event(Native.VK_MENU, 0, 0, UIntPtr.Zero);
                        Native.keybd_event(Native.VK_MENU, 0, Native.KEYEVENTF_KEYUP, UIntPtr.Zero);
                        Native.BringWindowToTop(prev);
                        Native.SetForegroundWindow(prev);
                    }
                }
            }
            finally
            {
                if (a3) Native.AttachThreadInput(tidMe, tidCore, false);
                if (a2) Native.AttachThreadInput(tidMe, tidPrev, false);
                if (a1) Native.AttachThreadInput(tidMe, tidNow, false);
            }
            bool restored = Native.GetForegroundWindow() == prev;
            return new Dictionary<string, object> { { "ok", restored }, { "restored", restored }, { "method", method } };
        }

        private static Dictionary<string, object> RestoreSkipped(string reason)
        {
            return new Dictionary<string, object> { { "ok", false }, { "restored", false }, { "reason", reason } };
        }

        private static Dictionary<string, object> RestoreIfUserActive(int minIdleMs)
        {
            if (minIdleMs <= 0) return null;
            uint? idleMs = Native.IdleMs();
            if (idleMs.HasValue && idleMs.Value >= (uint)minIdleMs) return null;
            var result = RestoreSkipped(idleMs.HasValue ? "user input active" : "last input time unavailable");
            result["idle_ms"] = idleMs;
            return result;
        }

        private static Dictionary<string, object> HandleCloseWindow(Dictionary<string, object> p)
        {
            long hwndVal = GetLong(p, "hwnd", 0);
            if (hwndVal == 0) return Err("close_window requires hwnd");
            IntPtr hwnd = new IntPtr(hwndVal);
            if (!Native.IsWindow(hwnd)) return new Dictionary<string, object> { { "ok", true }, { "already_closed", true } };
            if (Native.IsShellWindow(hwnd)) return Err("Refusing to close the desktop/taskbar window (that would open the Shut Down dialog)");
            bool posted = Native.PostMessage(hwnd, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            return new Dictionary<string, object> { { "ok", posted }, { "hwnd", hwndVal } };
        }

        private static Dictionary<string, object> HandleGetTree(Dictionary<string, object> p, int timeoutCapMs = 15000)
        {
            long hwndVal = GetLong(p, "hwnd", 0);
            if (hwndVal == 0) return Err("get_tree requires hwnd");
            IntPtr hwnd = new IntPtr(hwndVal);
            if (!Native.IsWindow(hwnd)) return Err("Invalid or closed hwnd");

            int maxElements = Math.Max(10, Math.Min(500, GetInt(p, "max_elements", 150)));
            int maxDepth = Math.Max(2, Math.Min(25, GetInt(p, "max_depth", 12)));
            int timeoutMs = Math.Min(timeoutCapMs, Math.Max(200, GetInt(p, "timeout_ms", 2500)));
            string query = GetStr(p, "query", "").Trim().ToLowerInvariant();
            string since = GetStr(p, "since", "").Trim();

            Regex queryRe = TreeQuery(query);

            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            var titleSb = new StringBuilder(512);
            Native.GetWindowText(hwnd, titleSb, titleSb.Capacity);

            var sw = Stopwatch.StartNew();
            TreeRead read;
            Exception error;
            if (!RunUia(() => ReadTree(hwnd, maxDepth, maxElements, timeoutMs, sw, queryRe), timeoutMs, out read, out error))
                return Err("UIA tree read timed out after " + timeoutMs + "ms");
            if (error != null) return Err("UIA tree read failed: " + error.Message);
            if (!Native.IsWindow(hwnd)) return Err("Window closed during UIA tree read");

            SnapshotEntry prevSnap = null;
            if (since == "latest") LatestByHwnd.TryGetValue(hwndVal, out prevSnap);
            else if (since.Length > 0) SnapshotById.TryGetValue(since, out prevSnap);
            bool isDiff = prevSnap != null && prevSnap.Hwnd == hwndVal && prevSnap.Query == query;

            var snap = new SnapshotEntry { Id = "s" + (++_snapSeq), Hwnd = hwndVal, Query = query };
            WindowRows windowRows;
            if (!RowsByHwnd.TryGetValue(hwndVal, out windowRows))
            {
                windowRows = new WindowRows();
                RowsByHwnd.Add(hwndVal, windowRows);
            }

            var outLines = new List<string>();
            foreach (TreeRow row in read.Rows)
            {
                int idx;
                if (!windowRows.RuntimeIdToRow.TryGetValue(row.Key, out idx))
                {
                    idx = windowRows.NextRowId++;
                    windowRows.RuntimeIdToRow.Add(row.Key, idx);
                }
                if (snap.Elements.ContainsKey(idx)) continue;
                snap.Elements.Add(idx, row.Element);
                string line = row.Indent + "[" + idx + "] " + row.Text;
                snap.Lines.Add(idx, line);
                outLines.Add(line);
            }

            Snapshots.AddLast(snap);
            SnapshotById[snap.Id] = snap;
            LatestByHwnd[hwndVal] = snap;
            if (Snapshots.Count > MaxSnapshots) RemoveSnapshot(Snapshots.First);

            string markdown;
            if (isDiff)
            {
                var diffLines = new List<string>();
                AppendDiff(snap, prevSnap, "+ ", diffLines);
                AppendDiff(prevSnap, snap, "- ", diffLines);
                markdown = diffLines.Count == 0 ? "no change since " + prevSnap.Id : string.Join("\n", diffLines);
            }
            else
            {
                markdown = string.Join("\n", outLines);
            }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "hwnd", hwndVal },
                { "pid", (int)pid },
                { "title", titleSb.ToString() },
                { "snapshot_id", snap.Id },
                { "walked", read.Walked },
                { "returned", outLines.Count },
                { "truncated", read.Truncated },
                { "diff", isDiff },
                { "ms", sw.ElapsedMilliseconds },
                { "markdown", markdown }
            };
        }

        private static Regex TreeQuery(string query)
        {
            var escaped = new List<string>();
            foreach (string part in query.Split('|'))
            {
                string term = part.Trim();
                if (term.Length > 0) escaped.Add(Regex.Escape(term));
            }
            return escaped.Count == 0 ? null :
                new Regex(string.Join("|", escaped), RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }

        private static void RemoveSnapshot(LinkedListNode<SnapshotEntry> node)
        {
            var snap = node.Value;
            Snapshots.Remove(node);
            SnapshotById.Remove(snap.Id);
            SnapshotEntry latest;
            if (LatestByHwnd.TryGetValue(snap.Hwnd, out latest) && ReferenceEquals(latest, snap))
            {
                LatestByHwnd.Remove(snap.Hwnd);
                RowsByHwnd.Remove(snap.Hwnd);
            }
        }

        private static void PruneClosedWindows()
        {
            var liveWindows = new Dictionary<long, bool>();
            for (var node = Snapshots.First; node != null;)
            {
                var next = node.Next;
                long hwnd = node.Value.Hwnd;
                bool live;
                if (!liveWindows.TryGetValue(hwnd, out live))
                    liveWindows[hwnd] = live = Native.IsWindow(new IntPtr(hwnd));
                if (!live) RemoveSnapshot(node);
                node = next;
            }
            foreach (long hwnd in ScreenshotByHwnd.Keys)
            {
                bool live;
                if (!liveWindows.TryGetValue(hwnd, out live)) live = Native.IsWindow(new IntPtr(hwnd));
                ScreenshotMeta removed;
                if (!live) ScreenshotByHwnd.TryRemove(hwnd, out removed);
            }
        }

        private static string WithoutRowId(string line)
        {
            int bracket = line.IndexOf('[');
            return line.Remove(bracket, line.IndexOf(']', bracket) - bracket + 2);
        }

        private static void AppendDiff(SnapshotEntry source, SnapshotEntry other, string prefix, List<string> diff)
        {
            // Match stable rows first, then match the remaining text without row numbers.
            // Count duplicate labels so adding/removing one identical control is still visible.
            var unmatched = new Dictionary<string, int>();
            foreach (var row in other.Lines)
            {
                string sameId;
                if (source.Lines.TryGetValue(row.Key, out sameId) && sameId == row.Value) continue;
                string normalized = WithoutRowId(row.Value);
                int count;
                unmatched.TryGetValue(normalized, out count);
                unmatched[normalized] = count + 1;
            }
            foreach (var row in source.Lines)
            {
                string sameId;
                if (other.Lines.TryGetValue(row.Key, out sameId) && sameId == row.Value) continue;
                string normalized = WithoutRowId(row.Value);
                int count;
                if (unmatched.TryGetValue(normalized, out count) && count > 0)
                    unmatched[normalized] = count - 1;
                else
                    diff.Add(prefix + row.Value);
            }
        }

        private static TreeRead ReadTree(IntPtr hwnd, int maxDepth, int maxElements, int timeoutMs, Stopwatch sw, Regex query)
        {
            var cache = new CacheRequest
            {
                TreeScope = TreeScope.Element | TreeScope.Children,
                TreeFilter = Automation.ControlViewCondition,
                AutomationElementMode = AutomationElementMode.Full
            };
            foreach (var property in new[]
            {
                AutomationElement.ControlTypeProperty,
                AutomationElement.NameProperty,
                AutomationElement.AutomationIdProperty,
                AutomationElement.IsEnabledProperty,
                AutomationElement.RuntimeIdProperty,
                AutomationElement.BoundingRectangleProperty,
                AutomationElement.HasKeyboardFocusProperty,
                AutomationElement.IsInvokePatternAvailableProperty,
                AutomationElement.IsValuePatternAvailableProperty,
                AutomationElement.IsTogglePatternAvailableProperty,
                AutomationElement.IsSelectionItemPatternAvailableProperty,
                AutomationElement.IsExpandCollapsePatternAvailableProperty,
                AutomationElement.IsRangeValuePatternAvailableProperty,
                AutomationElement.IsScrollPatternAvailableProperty,
                ValuePattern.ValueProperty,
                ValuePattern.IsReadOnlyProperty,
                TogglePattern.ToggleStateProperty,
                SelectionItemPattern.IsSelectedProperty,
                ExpandCollapsePattern.ExpandCollapseStateProperty
            }) cache.Add(property);

            var read = new TreeRead();
            using (cache.Activate())
            {
                var root = AutomationElement.FromHandle(hwnd);
                if (root == null) throw new InvalidOperationException("UIA FromHandle returned null");
                WalkElement(root, cache, 0, maxDepth, maxElements, timeoutMs, sw, query, read);
            }
            return read;
        }

        private static void WalkElement(
            AutomationElement el, CacheRequest cache, int depth, int maxDepth, int maxElements,
            int timeoutMs, Stopwatch sw, Regex query, TreeRead read)
        {
            if (read.Rows.Count >= maxElements || sw.ElapsedMilliseconds >= timeoutMs)
            {
                read.Truncated = true;
                return;
            }

            try
            {
                read.Walked++;
                AddTreeRow(el, depth, query, read);
                if (depth >= maxDepth) return;
                if (read.Rows.Count >= maxElements || sw.ElapsedMilliseconds >= timeoutMs)
                {
                    read.Truncated = true;
                    return;
                }

                // FromHandle cached the root's children. Every other element arrived in its parent's
                // cache, so request a fresh one-level cache only when descending into that element.
                var parent = depth == 0 ? el : el.GetUpdatedCache(cache);
                foreach (AutomationElement child in parent.CachedChildren)
                {
                    WalkElement(child, cache, depth + 1, maxDepth, maxElements, timeoutMs, sw, query, read);
                    if (read.Truncated) break;
                }
            }
            catch (ElementNotAvailableException)
            {
                // The provider removed this element during the walk.
            }
        }

        private static T Cached<T>(AutomationElement el, AutomationProperty property, T fallback)
        {
            object value = el.GetCachedPropertyValue(property, true);
            return value is T ? (T)value : fallback;
        }

        private static void AddTreeRow(AutomationElement el, int depth, Regex query, TreeRead read)
        {
            var info = el.Cached;
            var controlType = info.ControlType;
            string role = controlType == null ? "Control" : controlType.ProgrammaticName.Replace("ControlType.", "");
            string name = CleanRowText(info.Name);
            string autoId = (info.AutomationId ?? "").Trim();
            var actions = new List<string>();
            var state = new StringBuilder();

            if (!info.IsEnabled) state.Append(" [disabled]");
            if (info.HasKeyboardFocus) state.Append(" [focused]");
            if (Cached(el, AutomationElement.IsInvokePatternAvailableProperty, false)) actions.Add("invoke");

            string val = "";
            if (Cached(el, AutomationElement.IsValuePatternAvailableProperty, false))
            {
                val = CleanRowText(Cached(el, ValuePattern.ValueProperty, ""));
                if (!Cached(el, ValuePattern.IsReadOnlyProperty, true)) actions.Add("set_value");
            }
            if (Cached(el, AutomationElement.IsTogglePatternAvailableProperty, false))
            {
                actions.Add("toggle");
                var toggle = Cached(el, TogglePattern.ToggleStateProperty, ToggleState.Off);
                if (toggle == ToggleState.On) state.Append(" [checked]");
                if (toggle == ToggleState.Indeterminate) state.Append(" [indeterminate]");
            }
            if (Cached(el, AutomationElement.IsSelectionItemPatternAvailableProperty, false))
            {
                actions.Add("select");
                if (Cached(el, SelectionItemPattern.IsSelectedProperty, false)) state.Append(" [selected]");
            }
            if (Cached(el, AutomationElement.IsExpandCollapsePatternAvailableProperty, false))
            {
                actions.Add("expand");
                actions.Add("collapse");
                var expand = Cached(el, ExpandCollapsePattern.ExpandCollapseStateProperty, ExpandCollapseState.LeafNode);
                if (expand == ExpandCollapseState.Expanded || expand == ExpandCollapseState.PartiallyExpanded)
                    state.Append(" [expanded]");
                if (expand == ExpandCollapseState.Collapsed) state.Append(" [collapsed]");
            }
            if (Cached(el, AutomationElement.IsRangeValuePatternAvailableProperty, false)) actions.Add("set_range");
            if (Cached(el, AutomationElement.IsScrollPatternAvailableProperty, false)) actions.Add("scroll_bg");

            bool meaningful = name.Length > 0 || val.Length > 0 || actions.Count > 0;
            if (!meaningful) return;
            int[] runtimeId = Cached<int[]>(el, AutomationElement.RuntimeIdProperty, null);
            string key;
            if (runtimeId != null && runtimeId.Length > 0)
            {
                key = "r:" + string.Join(".", runtimeId);
            }
            else
            {
                string structuralKey = "s:" + depth + ":" + role + ":" + autoId + ":" + name;
                int occurrence;
                read.StructuralOccurrences.TryGetValue(structuralKey, out occurrence);
                read.StructuralOccurrences[structuralKey] = occurrence + 1;
                key = occurrence + ":" + structuralKey;
            }

            if (query != null && !query.IsMatch(role) && !query.IsMatch(name) &&
                !query.IsMatch(val) && !query.IsMatch(autoId)) return;

            var line = new StringBuilder(role);
            if (name.Length > 0) line.Append(" \"").Append(ShortRowText(name, 100)).Append('"');
            if (val.Length > 0) line.Append(" val=\"").Append(ShortRowText(val, 120)).Append('"');
            line.Append(state);
            if (actions.Count > 0) line.Append(" [").Append(string.Join(",", actions)).Append(']');
            read.Rows.Add(new TreeRow { Element = el, Key = key, Indent = new string(' ', Math.Min(depth, 6) * 2), Text = line.ToString() });
        }

        private static string CleanRowText(string text)
        {
            return (text ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
        }

        private static string ShortRowText(string text, int maxLength)
        {
            string shortened = text.Length > maxLength ? text.Substring(0, maxLength) + "..." : text;
            return shortened.Replace("\"", "\\\"");
        }

        // Token forms: "<snapshot_id>:<row>" (e.g. "s3:12"), or a bare row "12" against the window's latest snapshot.
        private static string ResolveToken(string token, ref long hwndVal, out AutomationElement el)
        {
            el = null;
            if (string.IsNullOrWhiteSpace(token)) return "Missing token";
            token = token.Trim();
            SnapshotEntry snap;
            int idx;
            int colon = token.IndexOf(':');
            if (colon < 0)
            {
                if (!int.TryParse(token, out idx)) return "Bad token '" + token + "' (use '<snapshot_id>:<row>' such as 's3:12')";
                if (hwndVal == 0 || !LatestByHwnd.TryGetValue(hwndVal, out snap)) return "No snapshot for this hwnd yet; call win_tree first";
            }
            else
            {
                if (!int.TryParse(token.Substring(colon + 1), out idx)) return "Bad token '" + token + "'";
                if (!SnapshotById.TryGetValue(token.Substring(0, colon), out snap)) return "Token expired: " + token + " (re-read with win_tree)";
            }
            if (hwndVal != 0 && snap.Hwnd != hwndVal)
                return "Token " + token + " belongs to window " + snap.Hwnd + ", not hwnd " + hwndVal;
            if (!snap.Elements.TryGetValue(idx, out el)) return "Row " + idx + " not in snapshot " + snap.Id;
            hwndVal = snap.Hwnd;
            return null;
        }

        // Keep the MTA alive for cached element references. When a provider blocks, later requests
        // use another worker without queuing behind the blocked one.
        private static bool RunUia<T>(Func<T> work, int timeoutMs, out T result, out Exception error)
        {
            result = default(T);
            error = null;
            var timer = Stopwatch.StartNew();
            UiaWorker worker;
            if (!IdleUiaWorkers.TryDequeue(out worker))
            {
                if (_uiaWorkers >= MaxUiaWorkers)
                {
                    error = new InvalidOperationException("UIA workers are busy with earlier calls");
                    return true;
                }
                worker = new UiaWorker();
                _uiaWorkers++;
            }

            T workerResult = default(T);
            Exception workerError = null;
            var completed = new TaskCompletionSource<bool>();
            worker.Submit(() =>
            {
                try { workerResult = work(); }
                catch (Exception ex) { workerError = ex; }
                finally
                {
                    IdleUiaWorkers.Enqueue(worker);
                    completed.SetResult(true);
                }
            });
            int remaining = Math.Max(0, timeoutMs - (int)timer.ElapsedMilliseconds);
            if (!completed.Task.Wait(remaining)) return false;

            result = workerResult;
            error = workerError;
            return true;
        }

        private static Dictionary<string, object> RunUia(
            string action, string token, Func<Stopwatch, Dictionary<string, object>> work)
        {
            var sw = Stopwatch.StartNew();
            Dictionary<string, object> result;
            Exception error;
            if (!RunUia(() => work(sw), ActionTimeoutMs, out result, out error))
            {
                return new Dictionary<string, object>
                {
                    { "ok", true }, { "action", action }, { "token", token }, { "pending", true },
                    { "note", "UIA call still running after " + ActionTimeoutMs + "ms. Re-read the tree before continuing." }
                };
            }
            return error != null ? Err(action + " failed: " + error.Message) : result;
        }

        private static void CheckActionDeadline(Stopwatch sw)
        {
            if (sw.ElapsedMilliseconds >= ActionTimeoutMs) throw new TimeoutException("UIA action timed out");
        }

        // Window that should receive posted input: the element's own HWND, else the focused child of the top window.
        private static IntPtr InputTarget(IntPtr top, AutomationElement el)
        {
            if (el != null)
            {
                var walker = TreeWalker.ControlViewWalker;
                for (var cur = el; cur != null; cur = walker.GetParent(cur))
                {
                    int h = cur.Current.NativeWindowHandle;
                    if (h == 0) continue;
                    var hp = new IntPtr(h);
                    if (hp == top || Native.IsChild(top, hp)) return hp;
                    break;
                }
            }
            IntPtr f = Native.FocusedChildOf(top);
            if (f != IntPtr.Zero && f != top) return f;
            // A window that never had focus (we launch in the background) has no focused child yet:
            // use its largest visible text-editor child (Edit, RichEdit*, Scintilla) instead of the frame.
            IntPtr best = IntPtr.Zero;
            long bestArea = 0;
            Native.EnumChildWindows(top, (h, l) =>
            {
                if (!Native.IsWindowVisible(h)) return true;
                var sb = new System.Text.StringBuilder(128);
                Native.GetClassName(h, sb, sb.Capacity);
                string cls = sb.ToString();
                if (cls == "Edit" || cls.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase) || cls.StartsWith("Scintilla", StringComparison.OrdinalIgnoreCase))
                {
                    Native.RECT r;
                    if (Native.GetWindowRect(h, out r))
                    {
                        long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
                        if (area > bestArea) { bestArea = area; best = h; }
                    }
                }
                return true;
            }, IntPtr.Zero);
            if (best != IntPtr.Zero) return best;
            return f != IntPtr.Zero ? f : top;
        }

        private static Dictionary<string, object> HandleAct(Dictionary<string, object> p)
        {
            string action = GetStr(p, "action", "").ToLowerInvariant();
            string token = GetStr(p, "token", "");
            long hwndVal = GetLong(p, "hwnd", 0);
            AutomationElement el = null;
            if (token.Length > 0)
            {
                string error = ResolveToken(token, ref hwndVal, out el);
                if (error != null) return Err(error);
            }

            IntPtr hwnd = new IntPtr(hwndVal);
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return Err(action + " requires a live hwnd or token");
            if (action == "wait_stable") return WaitStable(hwnd, p); // cap: act.wait_stable
            if (action != "wait_for" && Native.IsHungAppWindow(hwnd)) return NotResponding(hwnd, action);
            IntPtr fgBeforeAct = Native.GetForegroundWindow();
            var result = action == "drag_bg" ? DragWithRoute(hwnd, el, token, p) : HandleActTimed(action, hwnd, el, token, p);
            GuardFocus(result, hwnd, fgBeforeAct);
            return result;
        }

        private static bool IsOkResult(Dictionary<string, object> r)
        {
            return r != null && r.ContainsKey("ok") && Equals(r["ok"], true);
        }

        // Some input reached the app before a burst stopped: never redo that stroke another way.
        private static bool InputDelivered(Dictionary<string, object> r)
        {
            if (r == null) return false;
            if (r.ContainsKey("partial_input") && Equals(r["partial_input"], true)) return true;
            object c;
            return r.TryGetValue("clicks_delivered", out c) && Convert.ToInt64(c) > 0;
        }

        // GPU / WinUI canvases (Win11 Paint) ignore posted mouse messages, and agents lost a whole call finding that
        // out (T audit: 4/5 Paint runs). With `burst` omitted: a background drag whose pixels did not change is
        // redone once as a burst in the same call (same idle/occlusion gate, cursor + focus restored), and once that
        // works for an exe, later drags there go burst first. `burst:false` keeps the old background-only path.
        private static Dictionary<string, object> DragWithRoute(IntPtr hwnd, AutomationElement el, string token, Dictionary<string, object> p)
        {
            if (p.ContainsKey("burst") && p["burst"] != null) return HandleActTimed("drag_bg", hwnd, el, token, p);
            string exe = ExeNameOf(hwnd).ToLowerInvariant();
            var burstP = new Dictionary<string, object>(p);
            burstP["burst"] = true;

            if (exe.Length > 0 && BurstRoutes.Has(exe))
            {
                var br = HandleActTimed("drag_bg", hwnd, el, token, burstP);
                if (IsOkResult(br) || InputDelivered(br)) { br["auto_burst"] = "learned"; return br; }
                // Refused before any input (user active, occluded, off-monitor): the background drag is still safe.
                var bg = HandleActTimed("drag_bg", hwnd, el, token, p);
                bg["auto_burst"] = "refused";
                if (br != null && br.ContainsKey("error")) bg["auto_burst_error"] = br["error"];
                if (br != null && br.ContainsKey("code")) bg["auto_burst_code"] = br["code"];
                return bg;
            }

            var r = HandleActTimed("drag_bg", hwnd, el, token, p);
            object eff, ev;
            if (!IsOkResult(r) || !r.TryGetValue("effect", out eff) || !Equals(eff, "no_change")) return r;
            if (!r.TryGetValue("effect_evidence", out ev) || !Convert.ToString(ev).Contains("pixels")) return r;

            var b = HandleActTimed("drag_bg", hwnd, el, token, burstP);
            if (IsOkResult(b) || InputDelivered(b))
            {
                b["auto_burst"] = "retried";
                b["background_effect"] = "no_change";
                object bgMs;
                if (r.TryGetValue("effect_ms", out bgMs)) b["background_effect_ms"] = bgMs;
                object beff;
                if (IsOkResult(b) && exe.Length > 0 && b.TryGetValue("effect", out beff) && Equals(beff, "changed"))
                {
                    BurstRoutes.Add(exe);
                    b["auto_burst_learned"] = exe;
                }
                return b;
            }
            r["auto_burst"] = "refused";
            if (b != null && b.ContainsKey("error")) r["auto_burst_error"] = b["error"];
            if (b != null && b.ContainsKey("code")) r["auto_burst_code"] = b["code"];
            if (b != null && b.ContainsKey("next")) r["next"] = b["next"];
            return r;
        }

        // An app may activate itself when driven through UIA (Win11 Paint's brush-size slider does on set_range).
        // When the foreground moved from the user's window to the target's own process during this step, hand it
        // back with the same guarded restore win_open uses. Costs two GetForegroundWindow calls when nothing moved.
        private static void GuardFocus(Dictionary<string, object> result, IntPtr hwnd, IntPtr fgBefore)
        {
            if (result == null || fgBefore == IntPtr.Zero) return;
            IntPtr fgNow = Native.GetForegroundWindow();
            if (fgNow == fgBefore || fgNow == IntPtr.Zero) return;
            uint targetPid = Native.ResolvedWindowPid(hwnd);
            if (targetPid == 0 || Native.ResolvedWindowPid(fgNow) != targetPid || Native.ResolvedWindowPid(fgBefore) == targetPid) return;
            var rr = HandleRestoreForeground(new Dictionary<string, object> { { "hwnd", fgBefore.ToInt64() }, { "expected", fgNow.ToInt64() } });
            bool restored = rr != null && Equals(rr.ContainsKey("restored") ? rr["restored"] : null, true) &&
                Native.GetForegroundWindow() == fgBefore;
            if (restored) { result["focus_restored"] = true; result["focus_stolen_briefly"] = true; }
            else
            {
                result["focus_changed"] = true;
                result["focus_note"] = "the app took the foreground during this step and it could not be handed back";
            }
        }

        private static Dictionary<string, object> HandleActTimed(string action, IntPtr hwnd, AutomationElement el, string token, Dictionary<string, object> p)
        {
            BumpLateGen(hwnd); // a new step on this window: any late check still in flight is now stale

            // Effect evidence: snapshot before, compare after (UIA first, pixels only if UIA shows nothing).
            bool verify = InputActions.Contains(action) && GetBool(p, "verify", true);
            var probeSw = Stopwatch.StartNew();
            EffectProbe before = verify ? TakeProbe(hwnd) : null;
            double probeExact = probeSw.Elapsed.TotalMilliseconds;
            long probeMs = probeSw.ElapsedMilliseconds;
            var actSw = Stopwatch.StartNew();
            var result = HandleActCore(action, hwnd, el, token, p);
            double actMs = actSw.Elapsed.TotalMilliseconds;
            double effectExact = 0;
            if (verify && result != null && Equals(result.ContainsKey("ok") ? result["ok"] : null, true))
            {
                if (result.ContainsKey("pending")) result["effect"] = "unknown";
                else
                {
                    var effSw = Stopwatch.StartNew();
                    var late = AttachEffect(result, hwnd, before, GetBool(p, "effect_debug", false));
                    effectExact = effSw.Elapsed.TotalMilliseconds;
                    if (late != null) ScheduleLateCheck(hwnd, late, action);
                    result["effect_ms"] = (long)result["effect_ms"] + probeMs; // total verification overhead
                }
            }
            if (verify) AddT(result, "probe", probeExact);
            AddT(result, "act", actMs);
            if (effectExact > 0) AddT(result, "effect", effectExact);
            return result;
        }

        private static Dictionary<string, object> HandleActCore(
            string action, IntPtr hwnd, AutomationElement el, string token, Dictionary<string, object> p)
        {
            switch (action) // caps-begin:act
            {
                case "wait_for": return WaitForTree(p, hwnd);
                case "menu": return InvokeMenu(hwnd, p);
                case "drag_bg": return DragBg(hwnd, p);
            } // caps-end

            if (el != null || action == "scroll_bg")
                return RunUia(action, token, sw => HandleLiveAction(action, hwnd, el, token, p, sw));
            return HandleLiveAction(action, hwnd, el, token, p, Stopwatch.StartNew());
        }

        // ---- Effect evidence ----

        private static readonly HashSet<string> InputActions = new HashSet<string>
        {
            "invoke", "click_bg", "double_click_bg", "right_click_bg", "drag_bg", "type_bg", "key_bg", "scroll_bg",
            "menu", "set_value", "toggle", "select", "expand", "collapse", "set_range"
        };

        private const int EffectSettleMs = 25;
        private const int EffectPollMs = 25;
        private const int EffectMaxMs = 400;
        // A change counts as "large" (real) when any changed region is wider/taller than this (physical px) or
        // there are more than MaxSmallClusters separate regions. Smaller regions only count when they hold still
        // (a drawn dot, a tick), so an animating loading spinner or a blinking caret is never taken as an effect.
        private const int LargeChangePx = 160;
        private const int MaxSmallClusters = 3;

        private static EffectProbe TakeProbe(IntPtr hwnd)
        {
            var probe = new EffectProbe();
            var pixTask = Task.Run(() => CapturePixels(hwnd));
            probe.Uia = UiaSignature(hwnd, 400);
            probe.Windows = WindowsSignature(hwnd);
            probe.Pix = WaitCapture(pixTask, 700);
            return probe;
        }

        private static PixelFrame WaitCapture(Task<PixelFrame> task, int ms)
        {
            try { return task != null && task.Wait(ms) ? task.Result : null; }
            catch { return null; }
        }

        private static PixelFrame CaptureWithTimeout(IntPtr hwnd, int ms)
        {
            return WaitCapture(Task.Run(() => CapturePixels(hwnd)), ms);
        }

        // Returns the window state at the no_change verdict (for the late check), or null for any other verdict.
        private static EffectProbe AttachEffect(Dictionary<string, object> result, IntPtr hwnd, EffectProbe before, bool debug)
        {
            var sw = Stopwatch.StartNew();
            List<string> dbg = debug ? new List<string>() : null;
            string effect = "unknown", evidence = "none";
            EffectProbe lateBase = null;
            try
            {
                Thread.Sleep(EffectSettleMs);
                if (!Native.IsWindow(hwnd)) { effect = "changed"; evidence = "window_closed"; }
                else
                {
                    var pixTask = before.Pix != null ? Task.Run(() => CapturePixels(hwnd)) : null;
                    if (WindowsSignature(hwnd) != before.Windows) { effect = "changed"; evidence = "windows"; }
                    else
                    {
                        string uia = before.Uia != null ? UiaSignature(hwnd, 400) : null;
                        if (uia != null && uia != before.Uia) { effect = "changed"; evidence = "uia"; }
                        else if (before.Pix == null) { effect = "unknown"; evidence = "no_capture"; }
                        else
                        {
                            Native.RECT? caret = CaretRectInWindow(hwnd);
                            PixelFrame prev = null;
                            PixelFrame cur = WaitCapture(pixTask, 700);
                            for (;;)
                            {
                                if (cur == null) { effect = "unknown"; evidence = "capture_failed"; break; }
                                if (IsRealChange(before.Pix, prev, cur, caret, dbg, sw.ElapsedMilliseconds)) { effect = "changed"; evidence = "pixels"; break; }
                                if (sw.ElapsedMilliseconds >= EffectMaxMs)
                                {
                                    // Last cheap look for late reactions before calling it a no-op.
                                    if (!Native.IsWindow(hwnd)) { effect = "changed"; evidence = "window_closed"; }
                                    else if (WindowsSignature(hwnd) != before.Windows) { effect = "changed"; evidence = "windows"; }
                                    else
                                    {
                                        string late = before.Uia != null ? UiaSignature(hwnd, 300) : null;
                                        if (late != null && late != before.Uia) { effect = "changed"; evidence = "uia"; }
                                        else
                                        {
                                            effect = "no_change"; evidence = before.Uia != null ? "uia+pixels" : "pixels";
                                            lateBase = new EffectProbe { Uia = late ?? before.Uia, Windows = before.Windows, Pix = cur };
                                        }
                                    }
                                    break;
                                }
                                Thread.Sleep(EffectPollMs);
                                prev = cur;
                                cur = Native.IsWindow(hwnd) ? CaptureWithTimeout(hwnd, 700) : null;
                                if (!Native.IsWindow(hwnd)) { effect = "changed"; evidence = "window_closed"; break; }
                            }
                        }
                    }
                }
            }
            catch (Exception ex) { effect = "unknown"; evidence = "error: " + ex.Message; }
            result["effect"] = effect;
            result["effect_evidence"] = evidence;
            result["effect_ms"] = sw.ElapsedMilliseconds;
            if (dbg != null) result["effect_debug"] = dbg;
            return effect == "no_change" ? lateBase : null;
        }

        // Late-effect check (plan step 5b, option C): a no_change verdict is final for the call, but some apps
        // react after EffectMaxMs. LateCheckDelayMs after the step returns, a background thread compares the window
        // with its state at the verdict; if it changed, the next act/screenshot/get_tree on that window carries
        // late_effect. It never runs on the request loop, so it adds no wait to any call. Any newer step on the
        // window bumps its generation, which drops a check still in flight (its change could be the new step's).
        private const int LateCheckDelayMs = 700;
        private static readonly object _lateLock = new object();
        private static readonly Dictionary<long, long> _lateGen = new Dictionary<long, long>();
        private static readonly Dictionary<long, Dictionary<string, object>> _lateVerdicts = new Dictionary<long, Dictionary<string, object>>();

        private static long BumpLateGen(IntPtr hwnd)
        {
            long key = hwnd.ToInt64(), g;
            lock (_lateLock) { _lateGen.TryGetValue(key, out g); _lateGen[key] = ++g; }
            return g;
        }

        private static long LateGen(long key)
        {
            long g;
            lock (_lateLock) _lateGen.TryGetValue(key, out g);
            return g;
        }

        internal static Dictionary<string, object> TakeLateEffect(long key)
        {
            Dictionary<string, object> v;
            lock (_lateLock) { if (_lateVerdicts.TryGetValue(key, out v)) _lateVerdicts.Remove(key); }
            return v;
        }

        private static void ScheduleLateCheck(IntPtr hwnd, EffectProbe at, string action)
        {
            long key = hwnd.ToInt64();
            long gen = LateGen(key);
            var since = Stopwatch.StartNew();
            var t = new Thread(() =>
            {
                try
                {
                    Thread.Sleep(LateCheckDelayMs);
                    if (LateGen(key) != gen) return;
                    string evidence = null;
                    if (!Native.IsWindow(hwnd)) return; // closed: there is no next call on it to carry a note
                    if (WindowsSignature(hwnd) != at.Windows) evidence = "windows";
                    else
                    {
                        string uia = at.Uia != null ? UiaSignature(hwnd, 300) : null;
                        if (uia != null && uia != at.Uia) evidence = "uia";
                        else if (at.Pix != null)
                        {
                            // Two frames 60 ms apart: a small change must hold still (same spinner/caret rules).
                            Native.RECT? caret = CaretRectInWindow(hwnd);
                            PixelFrame f1 = CaptureWithTimeout(hwnd, 700);
                            Thread.Sleep(60);
                            PixelFrame f2 = f1 != null ? CaptureWithTimeout(hwnd, 700) : null;
                            if (f2 != null && IsRealChange(at.Pix, f1, f2, caret)) evidence = "pixels";
                        }
                    }
                    if (evidence == null) return;
                    lock (_lateLock)
                    {
                        long g;
                        _lateGen.TryGetValue(key, out g);
                        if (g != gen) return;
                        _lateVerdicts[key] = new Dictionary<string, object>
                        {
                            { "action", action }, { "evidence", evidence }, { "checked_after_ms", since.ElapsedMilliseconds },
                            { "note", "the earlier '" + action + "' step reported no_change, but the window changed after it returned: it likely took effect late; look before repeating it" }
                        };
                    }
                }
                catch { }
            }) { IsBackground = true, Name = "late-check" };
            t.Start();
        }

        private static string DescribeDiff(PixelDiff d, int cell)
        {
            var parts = new List<string>();
            foreach (var b in d.Boxes)
                parts.Add((b[0] * cell) + "," + (b[1] * cell) + " " + ((b[2] - b[0] + 1) * cell) + "x" + ((b[3] - b[1] + 1) * cell));
            return "changed=" + d.Changed + " large=" + d.Large + " boxes=[" + string.Join("; ", parts) + "]";
        }

        // --selftest (plan step 5a): the pure effect rules on synthetic frames, so a change to the wait knobs or
        // thresholds can be checked without a live app. Prints one JSON line; exit 0 = all cases pass.
        private static int EffectSelfTest()
        {
            const int cols = 60, rows = 80, cell = 8;
            Func<PixelFrame> blank = () =>
            {
                var g = new byte[cols * rows];
                for (int i = 0; i < g.Length; i++) g[i] = 240;
                return new PixelFrame { Gray = g, Cols = cols, Rows = rows, Cell = cell };
            };
            Func<PixelFrame, int, int, int, int, byte, PixelFrame> paint = (src, c0, r0, w, h, v) =>
            {
                var f = new PixelFrame { Gray = (byte[])src.Gray.Clone(), Cols = cols, Rows = rows, Cell = cell };
                for (int r = r0; r < r0 + h; r++) for (int c = c0; c < c0 + w; c++) f.Gray[r * cols + c] = v;
                return f;
            };
            var before = blank();
            var cases = new List<Dictionary<string, object>>();
            Action<string, bool, bool> add = (name, expect, got) =>
                cases.Add(new Dictionary<string, object> { { "name", name }, { "expect", expect }, { "got", got }, { "pass", expect == got } });

            add("no change", false, IsRealChange(before, null, blank(), null));
            // A drawn stroke 25 cells (200 px) long is larger than LargeChangePx: real on the first poll.
            var stroke = paint(before, 10, 40, 25, 1, 20);
            add("large change counts at once", true, IsRealChange(before, null, stroke, null));
            // A 2x2-cell dot: small, so it must hold still across two polls before it counts.
            var dot = paint(before, 30, 30, 2, 2, 20);
            add("small change waits for a second poll", false, IsRealChange(before, null, dot, null));
            add("static small dot counts", true, IsRealChange(before, dot, dot, null));
            // A spinner: the same small area keeps changing between polls.
            var spinA = paint(before, 30, 30, 2, 2, 20);
            var spinB = paint(before, 30, 30, 2, 2, 120);
            add("spinner does not count", false, IsRealChange(before, spinA, spinB, null));
            // A blinking caret inside the masked caret rect is ignored.
            var caretFrame = paint(before, 5, 5, 1, 3, 20);
            var caretRect = new Native.RECT { Left = 5 * cell, Top = 5 * cell, Right = 6 * cell - 1, Bottom = 8 * cell - 1 };
            add("masked caret blink does not count", false, IsRealChange(before, caretFrame, caretFrame, caretRect));
            // A resize (frame geometry changed) is always a change.
            var resized = new PixelFrame { Gray = new byte[cols * (rows + 1)], Cols = cols, Rows = rows + 1, Cell = cell };
            add("resize counts", true, IsRealChange(before, null, resized, null));

            bool ok = cases.TrueForAll(c => (bool)c["pass"]);
            Console.WriteLine(Json.Serialize(new Dictionary<string, object> { { "ok", ok }, { "cases", cases } }));
            return ok ? 0 : 1;
        }

        // Before -> now: a large change is real at once; a small one only once it holds still between two polls.
        private static bool IsRealChange(PixelFrame before, PixelFrame prev, PixelFrame now, Native.RECT? caret,
            List<string> dbg = null, long t = 0)
        {
            var d = DiffFrames(before, now, caret);
            if (dbg != null) dbg.Add("t=" + t + " vs_before " + DescribeDiff(d, now.Cell) + " cell=" + now.Cell);
            if (d.Changed == 0) return false;
            if (d.Large) return true;
            if (prev == null) return false;
            var moving = DiffFrames(prev, now, caret);
            if (dbg != null) dbg.Add("t=" + t + " vs_prev " + DescribeDiff(moving, now.Cell));
            if (moving.Large) return false;
            if (moving.Changed == 0) return true;
            // Static if no cell inside any changed region (dilated by 1) is still moving.
            foreach (var b in d.Boxes)
            {
                for (int r = Math.Max(0, b[1] - 1); r <= Math.Min(now.Rows - 1, b[3] + 1); r++)
                    for (int c = Math.Max(0, b[0] - 1); c <= Math.Min(now.Cols - 1, b[2] + 1); c++)
                        if (moving.Map[r * now.Cols + c]) return false;
            }
            return true;
        }

        private static string UiaSignature(IntPtr hwnd, int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            TreeRead read;
            Exception error;
            if (!RunUia(() => ReadTree(hwnd, 12, 300, timeoutMs, sw, null), timeoutMs + 100, out read, out error) ||
                error != null || read == null) return null;
            if (read.Truncated && sw.ElapsedMilliseconds >= timeoutMs) return null; // cut by time: not comparable
            var sb = new StringBuilder();
            foreach (TreeRow row in read.Rows) sb.Append(row.Key).Append('\u0001').Append(row.Text).Append('\n');
            return sb.ToString();
        }

        // Title + the process's visible top-level windows (dialogs, menus, popups opening/closing count as effects).
        private static string WindowsSignature(IntPtr hwnd)
        {
            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            var ids = new List<long>();
            Native.EnumWindows((h, l) =>
            {
                uint p2;
                Native.GetWindowThreadProcessId(h, out p2);
                if (p2 != pid || !Native.IsWindowVisible(h) || Native.IsCloaked(h)) return true;
                var cls = new StringBuilder(64);
                Native.GetClassName(h, cls, cls.Capacity);
                string c = cls.ToString();
                if (c == "tooltips_class32" || c.IndexOf("Tooltip", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                ids.Add(h.ToInt64());
                return true;
            }, IntPtr.Zero);
            ids.Sort();
            return TitleOf(hwnd) + "|" + string.Join(",", ids);
        }

        // Caret of the window's GUI thread in window-relative px (masked out of pixel diffs), if it is ours.
        private static Native.RECT? CaretRectInWindow(IntPtr hwnd)
        {
            uint pid;
            uint tid = Native.GetWindowThreadProcessId(hwnd, out pid);
            var gi = new Native.GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO)) };
            if (tid == 0 || !Native.GetGUIThreadInfo(tid, ref gi) || gi.hwndCaret == IntPtr.Zero) return null;
            if (gi.hwndCaret != hwnd && !Native.IsChild(hwnd, gi.hwndCaret)) return null;
            var tl = new Native.POINT { X = gi.rcCaret.Left, Y = gi.rcCaret.Top };
            var br = new Native.POINT { X = gi.rcCaret.Right, Y = gi.rcCaret.Bottom };
            Native.RECT wr;
            if (!Native.ClientToScreen(gi.hwndCaret, ref tl) || !Native.ClientToScreen(gi.hwndCaret, ref br) ||
                !Native.GetWindowRect(hwnd, out wr)) return null;
            return new Native.RECT { Left = tl.X - wr.Left - 3, Top = tl.Y - wr.Top - 3, Right = br.X - wr.Left + 3, Bottom = br.Y - wr.Top + 3 };
        }

        // PrintWindow (BitBlt only when the desktop pixels are provably the window's) -> grayscale cell grid.
        // At most one capture per window in flight: a PrintWindow that outlived its wait (app went unresponsive)
        // keeps its bitmap + DC until it returns, so later checks skip that window instead of piling up captures.
        private static readonly ConcurrentDictionary<long, byte> _capturing = new ConcurrentDictionary<long, byte>();

        private static PixelFrame CapturePixels(IntPtr hwnd)
        {
            long key = hwnd.ToInt64();
            if (!_capturing.TryAdd(key, 0)) return null;
            try { return CapturePixelsRaw(hwnd); }
            finally { byte ignored; _capturing.TryRemove(key, out ignored); }
        }

        private static PixelFrame CapturePixelsRaw(IntPtr hwnd)
        {
            if (!Native.IsWindow(hwnd) || Native.IsIconic(hwnd) || Native.IsHungAppWindow(hwnd)) return null;
            Native.RECT rc;
            if (!Native.GetWindowRect(hwnd, out rc)) return null;
            int w = rc.Right - rc.Left, h = rc.Bottom - rc.Top;
            if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return null;
            using (var raw = new Bitmap(w, h, PixelFormat.Format32bppRgb))
            {
                bool printed;
                using (var g = Graphics.FromImage(raw))
                {
                    IntPtr hdc = g.GetHdc();
                    try { printed = Native.PrintWindow(hwnd, hdc, Native.PW_RENDERFULLCONTENT); }
                    finally { g.ReleaseHdc(hdc); }
                }
                if (!printed || IsBlackFrame(raw))
                {
                    Native.RECT vis;
                    if (!Native.GetVisibleWindowRect(hwnd, out vis) || CheckDesktopGate(hwnd, vis, false) != null ||
                        !CopyDesktopPixels(raw, rc, vis)) return null;
                }
                return Downsample(raw);
            }
        }

        private static PixelFrame Downsample(Bitmap raw)
        {
            int w = raw.Width, h = raw.Height;
            int cell = Math.Max(2, (int)Math.Ceiling(Math.Max(w, h) / 300.0));
            int cols = (w + cell - 1) / cell, rows = (h + cell - 1) / cell;
            var data = raw.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            byte[] buf;
            int stride = data.Stride;
            try
            {
                buf = new byte[stride * h];
                Marshal.Copy(data.Scan0, buf, 0, buf.Length);
            }
            finally { raw.UnlockBits(data); }
            var sum = new int[cols * rows];
            var cnt = new int[cols * rows];
            var colOf = new int[w];
            for (int x = 0; x < w; x++) colOf[x] = x / cell;
            for (int y = 0; y < h; y++)
            {
                int rowBase = (y / cell) * cols;
                int off = y * stride;
                for (int x = 0; x < w; x++, off += 4)
                {
                    int idx = rowBase + colOf[x];
                    sum[idx] += (buf[off + 2] * 77 + buf[off + 1] * 150 + buf[off] * 29) >> 8;
                    cnt[idx]++;
                }
            }
            var gray = new byte[cols * rows];
            for (int i = 0; i < gray.Length; i++) gray[i] = (byte)(cnt[i] == 0 ? 0 : sum[i] / cnt[i]);
            return new PixelFrame { Gray = gray, Cols = cols, Rows = rows, Cell = cell };
        }

        private static PixelDiff DiffFrames(PixelFrame a, PixelFrame b, Native.RECT? mask)
        {
            var d = new PixelDiff();
            if (a.Cols != b.Cols || a.Rows != b.Rows || a.Cell != b.Cell)
            {
                d.Changed = 1; d.Large = true; d.Map = new bool[b.Cols * b.Rows];
                return d; // resized
            }
            int cols = b.Cols, rows = b.Rows, cell = b.Cell;
            d.Map = new bool[cols * rows];
            int mc0 = -1, mr0 = -1, mc1 = -2, mr1 = -2;
            if (mask.HasValue)
            {
                mc0 = mask.Value.Left / cell; mr0 = mask.Value.Top / cell;
                mc1 = mask.Value.Right / cell; mr1 = mask.Value.Bottom / cell;
            }
            for (int r = 0; r < rows; r++)
            {
                for (int c = 0; c < cols; c++)
                {
                    int i = r * cols + c;
                    if (Math.Abs(a.Gray[i] - b.Gray[i]) <= 10) continue;
                    if (c >= mc0 && c <= mc1 && r >= mr0 && r <= mr1) continue;
                    d.Map[i] = true;
                    d.Changed++;
                }
            }
            if (d.Changed == 0) return d;
            // Over 3% of the window changed: a real change whatever its shape (a small spinner never gets there).
            if (d.Changed * 100 > cols * rows * 3) { d.Large = true; return d; }
            // Cluster changed cells (gaps of up to 2 cells join), keep each cluster's bounding box.
            var seen = new bool[cols * rows];
            var queue = new Queue<int>();
            int largeCells = Math.Max(1, LargeChangePx / cell);
            for (int start = 0; start < d.Map.Length; start++)
            {
                if (!d.Map[start] || seen[start]) continue;
                int c0 = int.MaxValue, r0 = int.MaxValue, c1 = -1, r1 = -1;
                seen[start] = true;
                queue.Enqueue(start);
                while (queue.Count > 0)
                {
                    int i = queue.Dequeue();
                    int r = i / cols, c = i % cols;
                    if (c < c0) c0 = c; if (c > c1) c1 = c; if (r < r0) r0 = r; if (r > r1) r1 = r;
                    for (int dr = -2; dr <= 2; dr++)
                    {
                        int nr = r + dr;
                        if (nr < 0 || nr >= rows) continue;
                        for (int dc = -2; dc <= 2; dc++)
                        {
                            int nc = c + dc;
                            if (nc < 0 || nc >= cols) continue;
                            int j = nr * cols + nc;
                            if (d.Map[j] && !seen[j]) { seen[j] = true; queue.Enqueue(j); }
                        }
                    }
                }
                d.Boxes.Add(new[] { c0, r0, c1, r1 });
                if (d.Boxes.Count > 256) { d.Large = true; return d; } // scattered all over: real change
            }
            // Merge regions closer than MergeGapPx (an anti-aliased spinner diff splinters into fragments).
            int gap = Math.Max(1, MergeGapPx / cell);
            for (bool merged = true; merged;)
            {
                merged = false;
                for (int i = 0; i < d.Boxes.Count && !merged; i++)
                    for (int j = i + 1; j < d.Boxes.Count && !merged; j++)
                    {
                        int[] a1 = d.Boxes[i], b1 = d.Boxes[j];
                        if (a1[0] - gap <= b1[2] && b1[0] - gap <= a1[2] && a1[1] - gap <= b1[3] && b1[1] - gap <= a1[3])
                        {
                            d.Boxes[i] = new[] { Math.Min(a1[0], b1[0]), Math.Min(a1[1], b1[1]), Math.Max(a1[2], b1[2]), Math.Max(a1[3], b1[3]) };
                            d.Boxes.RemoveAt(j);
                            merged = true;
                        }
                    }
            }
            foreach (var box in d.Boxes)
                if (box[2] - box[0] + 1 > largeCells || box[3] - box[1] + 1 > largeCells) d.Large = true;
            if (d.Boxes.Count > MaxSmallClusters) d.Large = true;
            return d;
        }

        private const int MergeGapPx = 24;

        // wait_stable: until two captures ~200ms apart differ by no more than small regions (a spinner or caret
        // alone counts as stable; a page still painting / sliding does not). Waits through "not responding" spells.
        private static Dictionary<string, object> WaitStable(IntPtr hwnd, Dictionary<string, object> p)
        {
            int timeoutMs = Math.Max(450, Math.Min(8000, GetInt(p, "timeout_ms", 3000)));
            const int intervalMs = 200;
            var sw = Stopwatch.StartNew();
            PixelFrame prev = null;
            int captures = 0, failed = 0;
            bool hung = false;
            for (;;)
            {
                if (!Native.IsWindow(hwnd)) return Err("wait_stable: window closed while waiting");
                PixelFrame cur = null;
                hung = Native.IsHungAppWindow(hwnd);
                long remaining = timeoutMs - sw.ElapsedMilliseconds;
                if (remaining <= 0) break;
                if (!hung)
                {
                    cur = CaptureWithTimeout(hwnd, (int)Math.Min(700, remaining));
                    captures++;
                    if (cur == null) failed++;
                }
                if (cur != null && prev != null && !DiffFrames(prev, cur, CaretRectInWindow(hwnd)).Large)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "action", "wait_stable" }, { "stable", true },
                        { "elapsed_ms", sw.ElapsedMilliseconds }, { "captures", captures }
                    };
                }
                prev = cur;
                if (sw.ElapsedMilliseconds + intervalMs > timeoutMs) break;
                Thread.Sleep(intervalMs);
            }
            Dictionary<string, object> err;
            if (hung)
                err = ErrCode("app_not_responding", "wait_stable: window is still not responding after " + sw.ElapsedMilliseconds + "ms");
            else if (captures > 0 && failed == captures)
                err = ErrCode("capture_failed", "wait_stable: cannot capture this window (minimized, or PrintWindow returns black while it is covered)");
            else
                err = ErrCode("not_stable", "wait_stable: window still changing after " + sw.ElapsedMilliseconds + "ms (timeout_ms max 8000)");
            err["stable"] = false;
            err["elapsed_ms"] = sw.ElapsedMilliseconds;
            err["captures"] = captures;
            return err;
        }

        private static Dictionary<string, object> HandleLiveAction(
            string action, IntPtr hwnd, AutomationElement el, string token, Dictionary<string, object> p, Stopwatch sw)
        {
            switch (action) // caps-begin:act
            {
                case "invoke":
                    if (el == null) return TokenRequired(action);
                    object invoke;
                    if (!el.TryGetCurrentPattern(InvokePattern.Pattern, out invoke))
                        return ClickBg("click_bg", hwnd, el, token, p, sw, true);
                    CheckActionDeadline(sw);
                    ((InvokePattern)invoke).Invoke();
                    return ActionOk(action, token);

                case "set_value":
                    return ApplyPattern<ValuePattern>(action, token, el, ValuePattern.Pattern, sw,
                        pattern => pattern.SetValue(GetStr(p, "value", "")), "; use type_bg with this token");

                case "set_range":
                    if (el == null) return TokenRequired(action);
                    object input;
                    double value;
                    if (!p.TryGetValue("value", out input) ||
                        !double.TryParse(Convert.ToString(input, CultureInfo.InvariantCulture), NumberStyles.Float,
                            CultureInfo.InvariantCulture, out value) || double.IsNaN(value) || double.IsInfinity(value))
                        return Err("set_range requires a finite numeric value");
                    object range;
                    if (!el.TryGetCurrentPattern(RangeValuePattern.Pattern, out range))
                        return Err("Element does not support RangeValuePattern");
                    var slider = (RangeValuePattern)range;
                    var limits = slider.Current;
                    double min = limits.Minimum;
                    double max = limits.Maximum;
                    if (value < min || value > max)
                        return Err("set_range value must be between " + min + " and " + max);
                    if (limits.IsReadOnly) return Err("Element's range is read-only");
                    CheckActionDeadline(sw);
                    slider.SetValue(value);
                    return ActionOk(action, token);

                case "toggle":
                    return ApplyPattern<TogglePattern>(action, token, el, TogglePattern.Pattern, sw, pattern => pattern.Toggle());

                case "select":
                    return ApplyPattern<SelectionItemPattern>(action, token, el, SelectionItemPattern.Pattern, sw, pattern => pattern.Select());

                case "expand":
                    return ApplyPattern<ExpandCollapsePattern>(action, token, el, ExpandCollapsePattern.Pattern, sw, pattern => pattern.Expand());

                case "collapse":
                    return ApplyPattern<ExpandCollapsePattern>(action, token, el, ExpandCollapsePattern.Pattern, sw, pattern => pattern.Collapse());

                case "click_bg":
                case "double_click_bg":
                case "right_click_bg":
                    return ClickBg(action, hwnd, el, token, p, sw, false);

                case "type_bg":
                {
                    string inputText = GetStr(p, "text", "");
                    IntPtr target = InputTarget(hwnd, el);
                    CheckActionDeadline(sw);
                    foreach (char ch in inputText)
                        PostInput(target, Native.WM_CHAR, (IntPtr)(ch == '\n' ? '\r' : ch), IntPtr.Zero);
                    return new Dictionary<string, object> { { "ok", true }, { "action", action }, { "chars", inputText.Length }, { "target_hwnd", target.ToInt64() } };
                }

                case "key_bg":
                {
                    string keyName = GetStr(p, "key", "Return");
                    int vk = ResolveVk(keyName);
                    if (vk == 0)
                        return Err("Unsupported key '" + keyName + "'. Use Enter, Escape, Tab, Backspace, Delete, Insert, Space, arrows, Home, End, PageUp/Down, F1-F12, or single letters/digits. Use menu or invoke for shortcuts with modifiers.");
                    IntPtr target = InputTarget(hwnd, el);
                    uint scan = Native.MapVirtualKey((uint)vk, 0);
                    uint extended = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E ? 0x01000000u : 0;
                    uint keyData = (scan << 16) | extended;
                    CheckActionDeadline(sw);
                    // The target's message loop translates WM_KEYDOWN into WM_CHAR.
                    PostInput(target, Native.WM_KEYDOWN, (IntPtr)vk, (IntPtr)(int)(keyData | 1));
                    PostInput(target, Native.WM_KEYUP, (IntPtr)vk, (IntPtr)unchecked((int)(keyData | 0xC0000001u)));
                    return new Dictionary<string, object> { { "ok", true }, { "action", action }, { "vk", vk }, { "target_hwnd", target.ToInt64() } };
                }

                case "scroll_bg":
                    return ScrollBg(hwnd, el, p, sw);

                default:
                    return Err("Unknown action: " + action);
            } // caps-end
        }

        private static Dictionary<string, object> TokenRequired(string action)
        {
            return Err(action + " requires a token from win_tree/win_open (e.g. 's3:12')");
        }

        private static Dictionary<string, object> ActionOk(string action, string token)
        {
            return new Dictionary<string, object> { { "ok", true }, { "action", action }, { "token", token } };
        }

        private static Dictionary<string, object> ApplyPattern<T>(
            string action, string token, AutomationElement el, AutomationPattern pattern, Stopwatch sw, Action<T> apply,
            string hint = "")
        {
            if (el == null) return TokenRequired(action);
            object current;
            if (!el.TryGetCurrentPattern(pattern, out current))
                return Err("Element does not support " + typeof(T).Name + hint);
            CheckActionDeadline(sw);
            apply((T)current);
            return ActionOk(action, token);
        }

        private static void PostInput(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam)
        {
            if (!Native.PostMessage(hwnd, message, wParam, lParam))
                throw new InvalidOperationException("PostMessage 0x" + message.ToString("X") + " failed for window " +
                    hwnd.ToInt64() + " (Win32 error " + Marshal.GetLastWin32Error() + ")");
        }

        private static IntPtr PackPoint(Native.POINT pt)
        {
            return (IntPtr)((pt.Y << 16) | (pt.X & 0xFFFF));
        }

        private static Native.POINT ElementCenter(Rect rect)
        {
            return new Native.POINT { X = (int)(rect.Left + rect.Width / 2), Y = (int)(rect.Top + rect.Height / 2) };
        }

        private static IntPtr DeepestChildAtPoint(IntPtr hwnd, Native.POINT screen)
        {
            for (;;)
            {
                Native.POINT client = screen;
                if (!Native.ScreenToClient(hwnd, ref client)) return hwnd;
                IntPtr child = Native.ChildWindowFromPointEx(hwnd, client, Native.CWP_SKIPINVISIBLE);
                if (child == IntPtr.Zero || child == hwnd) return hwnd;
                hwnd = child;
            }
        }

        private static string ReadCoordinateFrame(IntPtr hwnd, bool screenshotCoords, out Native.POINT origin, out double scale)
        {
            origin = new Native.POINT();
            scale = 1.0;
            if (!screenshotCoords)
                return Native.ClientToScreen(hwnd, ref origin) ? null : "Cannot convert window client coordinates";

            ScreenshotMeta meta;
            if (!ScreenshotByHwnd.TryGetValue(hwnd.ToInt64(), out meta))
                return "No screenshot for this hwnd yet; capture one before using screenshot coordinates";
            Native.RECT bounds;
            if (!Native.GetWindowRect(hwnd, out bounds)) return "Cannot read window bounds";
            var shot = meta.WindowRect;
            if (bounds.Left != shot.Left || bounds.Top != shot.Top || bounds.Right != shot.Right || bounds.Bottom != shot.Bottom)
                return "Window moved/resized since the last win_screenshot (was " + (shot.Right - shot.Left) + "x" +
                    (shot.Bottom - shot.Top) + " at " + shot.Left + "," + shot.Top + ", now " + (bounds.Right - bounds.Left) + "x" +
                    (bounds.Bottom - bounds.Top) + " at " + bounds.Left + "," + bounds.Top +
                    "); capture again before using screenshot coordinates";
            origin = new Native.POINT { X = bounds.Left, Y = bounds.Top };
            scale = meta.Scale;
            return null;
        }

        private static Native.POINT ToScreenPoint(Native.POINT origin, double scale, int x, int y)
        {
            return new Native.POINT
            {
                X = checked(origin.X + (int)Math.Round(x / scale)),
                Y = checked(origin.Y + (int)Math.Round(y / scale))
            };
        }

        private static Dictionary<string, object> ClickBg(
            string action, IntPtr hwnd, AutomationElement el, string token, Dictionary<string, object> p, Stopwatch sw,
            bool elementOnly)
        {
            bool hasCoordinates = p.ContainsKey("x") && p["x"] != null && p.ContainsKey("y") && p["y"] != null;
            if (el == null && !hasCoordinates) return Err(action + " requires a token or explicit x and y coordinates");
            bool useElement = elementOnly || !hasCoordinates;
            int x = GetInt(p, "x", 0);
            int y = GetInt(p, "y", 0);
            Native.POINT pt;
            if (useElement)
            {
                var rect = el.Current.BoundingRectangle;
                if (rect.IsEmpty) return Err("Element has empty bounding rect");
                pt = ElementCenter(rect);
            }
            else
            {
                bool screenshotCoords = string.Equals(GetStr(p, "coord_space", ""), "screenshot", StringComparison.OrdinalIgnoreCase);
                Native.POINT origin;
                double scale;
                string error = ReadCoordinateFrame(hwnd, screenshotCoords, out origin, out scale);
                if (error != null) return Err(error);
                pt = ToScreenPoint(origin, scale, x, y);
            }

            if (GetBool(p, "burst", false))
            {
                // Real mouse click (SendInput) for surfaces that ignore posted clicks: shell (taskbar, Start),
                // WinUI 3 / GPU canvases, some Electron menus. Same gate and cleanup as drag_bg burst.
                bool right = action == "right_click_bg";
                CheckActionDeadline(sw);
                var burst = SendBurst(hwnd, action, new List<Native.POINT> { pt }, 1, 0,
                    right ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_LEFTDOWN,
                    right ? Native.MOUSEEVENTF_RIGHTUP : Native.MOUSEEVENTF_LEFTUP,
                    action == "double_click_bg" ? 2 : 1, GetBool(p, "raise", false));
                if (token.Length > 0 && burst.ContainsKey("ok") && Equals(burst["ok"], true)) burst["token"] = token;
                return burst;
            }

            IntPtr target = DeepestChildAtPoint(hwnd, pt);
            if (!Native.ScreenToClient(target, ref pt)) return Err("Cannot convert click coordinates for target window");
            IntPtr lParam = PackPoint(pt);
            CheckActionDeadline(sw);
            if (action == "right_click_bg")
            {
                PostInput(target, Native.WM_RBUTTONDOWN, (IntPtr)2, lParam);
                PostInput(target, Native.WM_RBUTTONUP, IntPtr.Zero, lParam);
            }
            else
            {
                PostInput(target, Native.WM_LBUTTONDOWN, (IntPtr)1, lParam);
                PostInput(target, Native.WM_LBUTTONUP, IntPtr.Zero, lParam);
                if (action == "double_click_bg")
                {
                    PostInput(target, Native.WM_LBUTTONDBLCLK, (IntPtr)1, lParam);
                    PostInput(target, Native.WM_LBUTTONUP, IntPtr.Zero, lParam);
                }
            }

            var result = new Dictionary<string, object>
            {
                { "ok", true }, { "action", action }, { "x", useElement ? pt.X : x }, { "y", useElement ? pt.Y : y },
                { "target_hwnd", target.ToInt64() }
            };
            if (token.Length > 0) result["token"] = token;
            return result;
        }

        private static bool TryReadPoint(object x, object y, out Native.POINT point)
        {
            point = new Native.POINT();
            return int.TryParse(Convert.ToString(x, CultureInfo.InvariantCulture), NumberStyles.Integer,
                       CultureInfo.InvariantCulture, out point.X) &&
                   int.TryParse(Convert.ToString(y, CultureInfo.InvariantCulture), NumberStyles.Integer,
                       CultureInfo.InvariantCulture, out point.Y);
        }

        private static Dictionary<string, object> DragBg(IntPtr hwnd, Dictionary<string, object> p)
        {
            var points = new List<Native.POINT>();
            object input;
            if (p.TryGetValue("points", out input))
            {
                var pairs = input as System.Collections.IList;
                if (pairs == null || pairs.Count < 2) return Err("drag_bg points requires at least two [x, y] pairs");
                foreach (object item in pairs)
                {
                    var pair = item as System.Collections.IList;
                    Native.POINT point;
                    if (pair == null || pair.Count != 2 || !TryReadPoint(pair[0], pair[1], out point))
                        return Err("drag_bg points must contain [x, y] pairs of integers");
                    points.Add(point);
                }
            }
            else
            {
                object x, y, toX, toY;
                Native.POINT start, end;
                if (!p.TryGetValue("x", out x) || !p.TryGetValue("y", out y) ||
                    !p.TryGetValue("to_x", out toX) || !p.TryGetValue("to_y", out toY) ||
                    !TryReadPoint(x, y, out start) || !TryReadPoint(toX, toY, out end))
                    return Err("drag_bg requires points or explicit integer x, y, to_x and to_y coordinates");
                points.Add(start);
                points.Add(end);
            }

            string space = GetStr(p, "coord_space", "window").ToLowerInvariant();
            if (space != "screenshot" && space != "window") return Err("drag_bg coord_space must be screenshot or window");
            Native.POINT origin;
            double scale;
            string error = ReadCoordinateFrame(hwnd, space == "screenshot", out origin, out scale);
            if (error != null) return Err(error);

            int steps = Math.Max(1, Math.Min(40, GetInt(p, "steps", 10)));
            int delayMs = Math.Max(0, Math.Min(25, GetInt(p, "step_delay_ms", 3)));
            int totalMoves = (points.Count - 1) * steps;
            if (totalMoves > 250)
                return Err("drag_bg exceeds max 250 interpolated moves (" + totalMoves + "); lower `steps` or split into shorter strokes");

            if (GetBool(p, "burst", false))
            {
                int estMs = totalMoves * (delayMs > 0 ? Math.Max(delayMs, 16) : 2);
                if (estMs > MaxBurstMs)
                    return Err("drag_bg burst estimated duration (~" + estMs + "ms for " + totalMoves +
                        " moves) exceeds 3500ms cap; lower `steps`/`step_delay_ms` or split into shorter strokes");
                var dragPts = new List<Native.POINT>(points.Count);
                foreach (var wp in points) dragPts.Add(ToScreenPoint(origin, scale, wp.X, wp.Y));
                return SendBurst(hwnd, "drag_bg", dragPts, steps, delayMs,
                    Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP, 1, GetBool(p, "raise", false));
            }
            return PostDrag(hwnd, points, origin, scale, steps, delayMs);
        }

        private const long MaxBurstMs = 3500;

        // Opt-in atomic SendInput mouse input for surfaces that ignore posted mouse messages: WinUI 3 /
        // DirectInk / GPU canvases (e.g. Win11 Paint) and shell surfaces (taskbar, Start). Strictly gated to
        // unoccluded windows fully on one monitor (the agent monitor when configured) + user idle; `raise` lifts
        // the target above normal windows (no activation) for the burst and restores its z-order. Aborts
        // immediately on any user key/mouse input without snapping away a user-moved cursor, and restores
        // cursor + foreground afterwards.
        // `burstPts` are screen points. Multi-point = drag stroke (button held across `steps` moves per segment);
        // a single point = click, repeated `clicks` times (2 = double-click).
        private static Dictionary<string, object> SendBurst(IntPtr hwnd, string action, List<Native.POINT> burstPts,
            int steps, int delayMs, uint downFlag, uint upFlag, int clicks, bool raise)
        {
            Native.RECT wRect;
            if (!Native.GetVisibleWindowRect(hwnd, out wRect)) return Err(action + " burst: cannot read window rect");
            var gateSw = Stopwatch.StartNew();
            var gate = CheckDesktopGate(hwnd, wRect, true);
            double gateMs = gateSw.Elapsed.TotalMilliseconds;
            ZOrderLift lift = null;
            if (gate != null && gate.Code == "occluded" && raise)
            {
                // Idle + point checks before lifting, so a refused burst never flashes the target over the user's windows.
                var pre = BurstPreCheck(action, wRect, burstPts);
                if (pre != null) return pre;
                lift = ZOrderLift.Raise(hwnd);
                gate = CheckDesktopGate(hwnd, wRect, true);
                if (gate != null)
                {
                    bool back = lift.Restore();
                    var refusal = GateRefusal(action + " burst", gate, true);
                    refusal["z_restored"] = back;
                    return refusal;
                }
            }
            if (gate != null) return GateRefusal(action + " burst", gate, false);
            Dictionary<string, object> res;
            bool zBack = false;
            try
            {
                res = SendBurstCore(hwnd, action, wRect, burstPts, steps, delayMs, downFlag, upFlag, clicks);
            }
            finally
            {
                // After the core's own cursor + foreground restore, put the window back where it was in z-order.
                if (lift != null) zBack = lift.Restore();
            }
            if (raise)
            {
                res["raised"] = lift != null;
                if (lift != null) { res["z_restored"] = zBack; res["raise_method"] = lift.Method; }
            }
            AddT(res, "gate", gateMs);
            return res;
        }

        // User-idle and point-inside-window checks shared by SendBurst (before any raise) and SendBurstCore.
        private static Dictionary<string, object> BurstPreCheck(string action, Native.RECT wRect, List<Native.POINT> burstPts)
        {
            Native.POINT savedCursor;
            bool haveCursor = Native.GetCursorPos(out savedCursor);
            IntPtr fgBefore = Native.GetForegroundWindow();
            uint? idle = Native.IdleMs();
            uint? lastTick = Native.LastInputTick();
            bool onlyOurLastBurst = lastTick.HasValue && _lastBurstInputTick.HasValue &&
                lastTick.Value == _lastBurstInputTick.Value &&
                haveCursor && _hasLastBurstCursor &&
                Math.Abs(savedCursor.X - _lastBurstCursor.X) <= 2 &&
                Math.Abs(savedCursor.Y - _lastBurstCursor.Y) <= 2 &&
                fgBefore == _lastBurstFg;
            if ((!onlyOurLastBurst && (!idle.HasValue || idle.Value < 200)) || Native.AnyModifierOrMouseHeld())
            {
                var busy = ErrCode("user_active", action + " burst refused: user input active (" +
                    (Native.AnyModifierOrMouseHeld() ? "a key or mouse button is held" :
                     "last input " + (idle.HasValue ? idle.Value + "ms" : "unknown") + " ago; needs 200ms idle") +
                    "). Nothing was sent; retry in a moment.");
                busy["idle_ms"] = idle;
                return busy;
            }
            if (burstPts.Count < 1) return Err(action + " burst requires at least one point");
            foreach (var sp in burstPts)
            {
                if (sp.X < wRect.Left || sp.X >= wRect.Right || sp.Y < wRect.Top || sp.Y >= wRect.Bottom)
                    return ErrCode("point_outside", action + " burst refused: point " + sp.X + "," + sp.Y +
                        " falls outside the target window's visible bounds (" + wRect.Left + "," + wRect.Top + " " +
                        (wRect.Right - wRect.Left) + "x" + (wRect.Bottom - wRect.Top) + ")");
            }
            return null;
        }

        // Mark how many clicks of a multi-click burst already landed (so an agent does not blindly repeat them).
        private static Dictionary<string, object> Delivered(Dictionary<string, object> d, int clicks)
        {
            d["clicks_delivered"] = clicks;
            return d;
        }

        // The button went down before the burst stopped: part of a stroke (a drag/drop mid-path) was delivered.
        private static Dictionary<string, object> Partial(Dictionary<string, object> d)
        {
            d["partial_input"] = true;
            return d;
        }

        // True when the top-level window under screen point `pt` is the target itself (owned popups count as
        // covers, as in the gate), so a button-down there reaches the target and not a popup that appeared meanwhile.
        private static bool PointHitsTarget(IntPtr hwnd, Native.POINT pt)
        {
            IntPtr under = Native.WindowFromPoint(pt);
            if (under == IntPtr.Zero) return false;
            IntPtr root = Native.GetAncestor(under, Native.GA_ROOT);
            return root == hwnd || under == hwnd;
        }

        private static Dictionary<string, object> SendBurstCore(IntPtr hwnd, string action, Native.RECT wRect,
            List<Native.POINT> burstPts, int steps, int delayMs, uint downFlag, uint upFlag, int clicks)
        {
            {
                var pre = BurstPreCheck(action, wRect, burstPts);
                if (pre != null) return pre;
                Native.POINT savedCursor;
                bool haveCursor = Native.GetCursorPos(out savedCursor);
                IntPtr fgBefore = Native.GetForegroundWindow();
                uint targetPid;
                Native.GetWindowThreadProcessId(hwnd, out targetPid);
                var screenPts = burstPts;

                int vx = Native.GetSystemMetrics(76); // SM_XVIRTUALSCREEN
                int vy = Native.GetSystemMetrics(77); // SM_YVIRTUALSCREEN
                int vw = Math.Max(1, Native.GetSystemMetrics(78) - 1); // SM_CXVIRTUALSCREEN - 1
                int vh = Math.Max(1, Native.GetSystemMetrics(79) - 1); // SM_CYVIRTUALSCREEN - 1
                int sz = Marshal.SizeOf(typeof(Native.MOUSE_ONLY_INPUT));
                Func<Native.POINT, uint, bool> sendAbs = (pt, flags) =>
                {
                    int ax = (int)Math.Round(((pt.X - vx) * 65535.0) / vw);
                    int ay = (int)Math.Round(((pt.Y - vy) * 65535.0) / vh);
                    var arr = new[]
                    {
                        new Native.MOUSE_ONLY_INPUT
                        {
                            type = Native.INPUT_MOUSE,
                            mi = new Native.MOUSEINPUT
                            {
                                dx = ax, dy = ay,
                                dwFlags = flags | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK
                            }
                        }
                    };
                    return Native.SendInput(1, arr, sz) == 1;
                };

                bool downSent = false;
                bool completed = false;
                bool focusTaken = false, focusRestored = false;
                string focusNote = null;
                bool restoreTried = false;
                bool userMovedMouse = false;
                Native.POINT lastSp = screenPts[0];
                var burstSw = Stopwatch.StartNew();
                double cleanupMs = 0, inputMs = 0;
                int sent = 0;
                try
                {
                    if (!sendAbs(screenPts[0], Native.MOUSEEVENTF_MOVE)) return Err(action + " burst: SendInput move failed");
                    Thread.Sleep(Math.Max(5, delayMs));
                    for (int click = 0; click < clicks; click++)
                    {
                    if (click > 0) Thread.Sleep(40); // well inside the system double-click time
                    if (Native.AnyUserInterruptKeyHeld()) return Delivered(ErrCode("user_interrupted", action + " burst interrupted by user input (button released, cursor restored); retry when the user is idle"), click);
                    Native.POINT preDownCur;
                    if (Native.GetCursorPos(out preDownCur) &&
                        (Math.Abs(preDownCur.X - lastSp.X) > 24 || Math.Abs(preDownCur.Y - lastSp.Y) > 24))
                    {
                        userMovedMouse = true;
                        return Delivered(ErrCode("user_interrupted", action + " burst interrupted by user mouse movement (button released; cursor left where the user moved it); retry when the user is idle"), click);
                    }
                    if (!PointHitsTarget(hwnd, screenPts[0]))
                    {
                        var tc = ErrCode("target_changed", action + " burst stopped before " + (click == 0 ? "pressing" : "click " + (click + 1) +
                            " (" + click + " click(s) already delivered)") +
                            ": another window (a popup or dialog?) is now under the point. Re-read the screen before retrying.");
                        tc["clicks_delivered"] = click;
                        return tc;
                    }
                    // MOVE with the press: the button goes down exactly at the checked point, not where the cursor drifted.
                    if (!sendAbs(screenPts[0], downFlag | Native.MOUSEEVENTF_MOVE)) return Err(action + " burst: SendInput down failed");
                    downSent = true;
                    if (click == 0) sent = 1;
                    for (int segment = 1; segment < screenPts.Count; segment++)
                    {
                        var st = screenPts[segment - 1];
                        var en = screenPts[segment];
                        for (int step = 1; step <= steps; step++)
                        {
                            // Sleep first, THEN check elapsed time, keys, and cursor drift before injecting the next move.
                            if (delayMs > 0) Thread.Sleep(delayMs);
                            if (burstSw.ElapsedMilliseconds > MaxBurstMs)
                                return Partial(Err(action + " burst aborted: exceeded 3500ms stroke time cap (button released and cursor restored)"));
                            if (Native.AnyUserInterruptKeyHeld())
                                return Partial(ErrCode("user_interrupted", action + " burst interrupted by user input (button released, cursor restored); retry when the user is idle"));
                            Native.POINT curNow;
                            if (Native.GetCursorPos(out curNow) &&
                                (Math.Abs(curNow.X - lastSp.X) > 24 || Math.Abs(curNow.Y - lastSp.Y) > 24))
                            {
                                userMovedMouse = true;
                                return Partial(ErrCode("user_interrupted", action + " burst interrupted by user mouse movement (button released; cursor left where the user moved it); retry when the user is idle"));
                            }

                            double frac = (double)step / steps;
                            var pt = new Native.POINT
                            {
                                X = (int)Math.Round(st.X + (en.X - st.X) * frac),
                                Y = (int)Math.Round(st.Y + (en.Y - st.Y) * frac)
                            };
                            if (!sendAbs(pt, Native.MOUSEEVENTF_MOVE)) return Partial(Err(action + " burst: SendInput move failed"));
                            lastSp = pt;
                            sent++;
                        }
                    }
                    // Keep downSent set if the release fails, so the finally block retries it.
                    if (!sendAbs(lastSp, upFlag)) return Err(action + " burst: SendInput button release failed");
                    downSent = false;
                    }
                    completed = true;
                }
                finally
                {
                    double cleanupStart = burstSw.Elapsed.TotalMilliseconds;
                    inputMs = cleanupStart;
                    if (downSent) sendAbs(lastSp, upFlag);
                    if (haveCursor && !userMovedMouse) Native.SetCursorPos(savedCursor.X, savedCursor.Y);
                    // The target app activates itself when it processes the click, a moment after SendInput
                    // returns: wait up to ~150ms for that, then hand focus back. Right-click is left alone
                    // (restoring focus would dismiss the context menu it just opened) and reported instead.
                    // Gate on the window (not the process): the user's window may share a process with the target
                    // (Explorer, UWP frames, multi-window apps). Restore only when the target's process took focus.
                    if (sent > 0 && fgBefore != IntPtr.Zero && Native.IsWindow(fgBefore) && fgBefore != hwnd)
                    {
                        IntPtr fgNow = Native.GetForegroundWindow();
                        for (int w = 0; completed && w < 6 && fgNow == fgBefore; w++) { Thread.Sleep(25); fgNow = Native.GetForegroundWindow(); }
                        uint nowPid = 0;
                        if (fgNow != IntPtr.Zero) Native.GetWindowThreadProcessId(fgNow, out nowPid);
                        if (fgNow == fgBefore) focusNote = "the target had not taken focus within 150ms";
                        else if (nowPid != targetPid) focusNote = "focus moved to another process (not restored)";
                        else if (downFlag == Native.MOUSEEVENTF_RIGHTDOWN) focusNote = "right-click: focus left with the menu";
                        else
                        {
                            // Two attempts: the target can finish its own click-activation just after the first
                            // hand-back and take focus again. SwitchToThisWindow (the fallback when SetForegroundWindow
                            // is refused) is asynchronous, so each attempt waits up to ~150ms for the switch to land.
                            // Never press Alt here (no_alt): the lone-Alt unlock would land in the target.
                            Dictionary<string, object> rf = null;
                            restoreTried = true;
                            for (int attempt = 0; attempt < 2; attempt++)
                            {
                                IntPtr cur = Native.GetForegroundWindow();
                                if (cur == IntPtr.Zero) { Thread.Sleep(30); cur = Native.GetForegroundWindow(); } // mid-switch
                                uint curPid = 0;
                                if (cur != IntPtr.Zero) Native.GetWindowThreadProcessId(cur, out curPid);
                                if (cur == fgBefore) break;
                                if (curPid != targetPid) { focusNote = "focus moved to another window (not restored)"; break; }
                                // Second attempt only if nobody has touched the mouse/keyboard since our input: a
                                // user click into the target during the re-check must not be undone.
                                uint? idleNow = Native.IdleMs();
                                if (attempt > 0 && (!idleNow.HasValue || idleNow.Value < 40 || Native.AnyModifierOrMouseHeld()))
                                {
                                    focusNote = "the user is active in the target; focus left there";
                                    break;
                                }
                                rf = HandleRestoreForeground(new Dictionary<string, object>
                                {
                                    { "hwnd", fgBefore.ToInt64() }, { "expected", cur.ToInt64() }, { "no_alt", true }
                                });
                                for (int w = 0; w < 6 && Native.GetForegroundWindow() != fgBefore; w++) Thread.Sleep(25);
                                if (Native.GetForegroundWindow() == fgBefore)
                                {
                                    Thread.Sleep(50); // did the target's late activation take it back?
                                    if (Native.GetForegroundWindow() == fgBefore) break;
                                }
                            }
                            if (rf == null) rf = new Dictionary<string, object>();
                            if (focusNote == null && Native.GetForegroundWindow() != fgBefore)
                                focusNote = "restore failed: " + Convert.ToString(rf.ContainsKey("reason") ? rf["reason"] : rf.ContainsKey("error") ? rf["error"] : rf.ContainsKey("method") ? rf["method"] : "unknown");
                        }
                    }
                    IntPtr expectedFg = (fgBefore != IntPtr.Zero && Native.IsWindow(fgBefore)) ? fgBefore : Native.GetForegroundWindow();
                    // Wait one Windows RIT tick so our own SendInput/SetCursorPos timestamp settles, then
                    // arm `onlyOurLastBurst` ONLY if the stroke completed cleanly and the user did not move
                    // the cursor or switch focus during cleanup.
                    Thread.Sleep(20);
                    Native.POINT settledCur = default(Native.POINT);
                    bool settledCursorOk = completed && haveCursor && Native.GetCursorPos(out settledCur) &&
                        Math.Abs(settledCur.X - savedCursor.X) <= 2 && Math.Abs(settledCur.Y - savedCursor.Y) <= 2;
                    IntPtr settledFg = Native.GetForegroundWindow();
                    // Measured after cleanup settles, whatever the path: true when focus ended somewhere else
                    // (right-click menu, Start, a window of another process the click opened, a refused restore).
                    focusTaken = fgBefore != IntPtr.Zero && settledFg != fgBefore;
                    focusRestored = restoreTried && !focusTaken;
                    if (focusTaken && focusNote == null) focusNote = "focus moved after the burst";
                    if (settledCursorOk && settledFg == expectedFg && !Native.AnyModifierOrMouseHeld())
                    {
                        _lastBurstInputTick = Native.LastInputTick();
                        _lastBurstCursor = settledCur;
                        _hasLastBurstCursor = true;
                        _lastBurstFg = settledFg;
                    }
                    else
                    {
                        _lastBurstInputTick = null;
                        _hasLastBurstCursor = false;
                        _lastBurstFg = IntPtr.Zero;
                    }
                    cleanupMs = burstSw.Elapsed.TotalMilliseconds - cleanupStart;
                }
                var okRes = new Dictionary<string, object>
                {
                    { "ok", true }, { "action", action }, { "delivery", "burst" },
                    { "points_sent", sent }, { "clicks", clicks }, { "target_hwnd", hwnd.ToInt64() },
                    { "focus_changed", focusTaken }, { "focus_restored", focusRestored }
                };
                if (focusTaken && focusNote != null) okRes["focus_note"] = focusNote;
                AddT(okRes, "input", inputMs);
                AddT(okRes, "cleanup", cleanupMs); // release, cursor restore, focus hand-back wait, settle
                return okRes;
            }
        }

        private static Dictionary<string, object> PostDrag(IntPtr hwnd, List<Native.POINT> points, Native.POINT origin,
            double scale, int steps, int delayMs)
        {
            IntPtr target = DeepestChildAtPoint(hwnd, ToScreenPoint(origin, scale, points[0].X, points[0].Y));
            for (int i = 0; i < points.Count; i++)
            {
                var point = ToScreenPoint(origin, scale, points[i].X, points[i].Y);
                if (!Native.ScreenToClient(target, ref point)) return Err("Cannot convert drag coordinates for target window");
                if (point.X < short.MinValue || point.X > short.MaxValue || point.Y < short.MinValue || point.Y > short.MaxValue)
                    return Err("drag_bg coordinates are outside the target's mouse message range");
                points[i] = point;
            }

            IntPtr last = PackPoint(points[0]);
            var held = (IntPtr)Native.MK_LBUTTON;
            PostInput(target, Native.WM_MOUSEMOVE, IntPtr.Zero, last);
            PostInput(target, Native.WM_LBUTTONDOWN, held, last);
            try
            {
                for (int segment = 1; segment < points.Count; segment++)
                {
                    var start = points[segment - 1];
                    var end = points[segment];
                    for (int step = 1; step <= steps; step++)
                    {
                        double fraction = (double)step / steps;
                        var point = new Native.POINT
                        {
                            X = (int)Math.Round(start.X + (end.X - start.X) * fraction),
                            Y = (int)Math.Round(start.Y + (end.Y - start.Y) * fraction)
                        };
                        if (delayMs > 0) Thread.Sleep(delayMs);
                        IntPtr next = PackPoint(point);
                        PostInput(target, Native.WM_MOUSEMOVE, held, next);
                        last = next;
                    }
                }
                PostInput(target, Native.WM_LBUTTONUP, IntPtr.Zero, last);
            }
            catch
            {
                // Try to release the button at the last delivered point without hiding the original error.
                Native.PostMessage(target, Native.WM_LBUTTONUP, IntPtr.Zero, last);
                throw;
            }

            return new Dictionary<string, object>
            {
                { "ok", true }, { "action", "drag_bg" }, { "points_sent", 1 + (points.Count - 1) * steps },
                { "target_hwnd", target.ToInt64() }
            };
        }

        private static Dictionary<string, object> ScrollBg(IntPtr hwnd, AutomationElement el, Dictionary<string, object> p, Stopwatch sw)
        {
            string direction = GetStr(p, "direction", "down").ToLowerInvariant();
            if (direction != "up" && direction != "down") return Err("scroll_bg direction must be up or down");
            int amount = Math.Max(1, Math.Min(20, GetInt(p, "amount", 3)));
            bool up = direction == "up";
            var result = new Dictionary<string, object>
            {
                { "ok", true }, { "action", "scroll_bg" }, { "direction", direction }, { "amount", amount }
            };

            var scrollElement = el ?? AutomationElement.FromHandle(hwnd);
            object pattern;
            if (scrollElement != null && scrollElement.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern))
            {
                var scroll = (ScrollPattern)pattern;
                if (scroll.Current.VerticallyScrollable)
                {
                    var increment = up ? ScrollAmount.SmallDecrement : ScrollAmount.SmallIncrement;
                    for (int i = 0; i < amount; i++)
                    {
                        CheckActionDeadline(sw);
                        scroll.Scroll(ScrollAmount.NoAmount, increment);
                    }
                    return result;
                }
            }

            Native.RECT winRect;
            if (!Native.GetWindowRect(hwnd, out winRect)) return Err("Cannot read window bounds");
            var pt = new Native.POINT
            {
                X = winRect.Left + (winRect.Right - winRect.Left) / 2,
                Y = winRect.Top + (winRect.Bottom - winRect.Top) / 2
            };
            if (el != null)
            {
                var bounds = el.Current.BoundingRectangle;
                if (!bounds.IsEmpty) pt = ElementCenter(bounds);
            }
            IntPtr target = InputTarget(hwnd, el);
            CheckActionDeadline(sw);
            int delta = (up ? 120 : -120) * amount;
            PostInput(target, Native.WM_MOUSEWHEEL, (IntPtr)(delta << 16), PackPoint(pt));
            result["target_hwnd"] = target.ToInt64();
            return result;
        }

        private static Dictionary<string, object> WaitForTree(Dictionary<string, object> p, IntPtr hwnd)
        {
            string query = GetStr(p, "query", "").Trim();
            Regex queryRe = TreeQuery(query);
            if (queryRe == null) return Err("wait_for requires a non-empty query");

            int timeoutMs = Math.Max(1, Math.Min(8000, GetInt(p, "timeout_ms", 2500)));
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                int remaining = timeoutMs - (int)sw.ElapsedMilliseconds;
                if (remaining <= 0) break;
                if (!Native.IsWindow(hwnd)) return Err("Window closed while waiting for query: " + query);
                int pollTimeout = Math.Min(remaining, ActionTimeoutMs);
                var poll = Stopwatch.StartNew();
                TreeRead read;
                Exception error;
                if (RunUia(() => ReadTree(hwnd, 12, 60, pollTimeout, poll, queryRe), pollTimeout, out read, out error) &&
                    error == null && read.Rows.Count > 0)
                {
                    if (!Native.IsWindow(hwnd)) return Err("Window closed while waiting for query: " + query);
                    // Wait results are informational. Only get_tree publishes row tokens.
                    var lines = new List<string>();
                    foreach (TreeRow row in read.Rows) lines.Add(row.Indent + row.Text);
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "action", "wait_for" }, { "matched", lines.Count },
                        { "markdown", string.Join("\n", lines) }
                    };
                }

                remaining = timeoutMs - (int)sw.ElapsedMilliseconds;
                if (remaining > 0) Thread.Sleep(Math.Min(100, remaining));
            }
            return Err("wait_for timed out for query: " + query);
        }

        private static Dictionary<string, object> InvokeMenu(IntPtr hwnd, Dictionary<string, object> p)
        {
            object input;
            if (!p.TryGetValue("menu_path", out input)) return Err("menu requires menu_path");
            var parts = new List<string>();
            if (input is string)
            {
                parts.AddRange(((string)input).Split('>'));
            }
            else if (input is System.Collections.IList)
            {
                foreach (object part in (System.Collections.IList)input)
                {
                    if (!(part is string)) return Err("menu_path must contain menu labels");
                    parts.Add((string)part);
                }
            }
            if (parts.Count == 0 || parts.Exists(string.IsNullOrWhiteSpace))
                return Err("menu_path must contain menu labels");

            IntPtr menu = Native.GetMenu(hwnd);
            if (menu == IntPtr.Zero) return Err("Window has no classic Win32 menu; use UIA invoke for custom, ribbon, or UWP menus");
            var caption = new StringBuilder(512);
            for (int depth = 0; depth < parts.Count; depth++)
            {
                string label = parts[depth].Trim();
                int count = Native.GetMenuItemCount(menu);
                int index;
                for (index = 0; index < count; index++)
                {
                    caption.Clear();
                    if (Native.GetMenuString(menu, (uint)index, caption, caption.Capacity, Native.MF_BYPOSITION) == 0) continue;
                    if (string.Equals(MenuLabel(caption.ToString()), label, StringComparison.OrdinalIgnoreCase)) break;
                }
                if (index >= count) return Err("Menu item not found: " + label);
                uint state = Native.GetMenuState(menu, (uint)index, Native.MF_BYPOSITION);
                if (state == uint.MaxValue) return Err("Menu item is unavailable: " + label);
                if ((state & Native.MF_DISABLED_OR_GRAYED) != 0) return Err("Menu item is disabled: " + label);

                if (depth == parts.Count - 1)
                {
                    uint id = Native.GetMenuItemID(menu, index);
                    if (id > ushort.MaxValue) return Err("Menu item has no Win32 command ID: " + label);
                    PostInput(hwnd, Native.WM_COMMAND, (IntPtr)(int)id, IntPtr.Zero);
                    return new Dictionary<string, object> { { "ok", true }, { "action", "menu" }, { "command_id", id } };
                }

                menu = Native.GetSubMenu(menu, index);
                if (menu == IntPtr.Zero) return Err("Menu item has no submenu: " + label);
            }
            return Err("menu_path must identify a command");
        }

        private static string MenuLabel(string caption)
        {
            var label = new StringBuilder(caption.Length);
            for (int i = 0; i < caption.Length && caption[i] != '\t'; i++)
            {
                if (caption[i] != '&') label.Append(caption[i]);
                else if (i + 1 < caption.Length && caption[i + 1] == '&') label.Append(caption[++i]);
            }
            return label.ToString().Trim();
        }

        // Returns 0 for unsupported keys (never silently substitutes Enter).
        private static int ResolveVk(string key)
        {
            string k = (key ?? "").Trim().ToLowerInvariant();
            switch (k)
            {
                case "return": case "enter": return 0x0D;
                case "escape": case "esc": return 0x1B;
                case "tab": return 0x09;
                case "backspace": return 0x08;
                case "delete": case "del": return 0x2E;
                case "space": return 0x20;
                case "up": case "arrowup": return 0x26;
                case "down": case "arrowdown": return 0x28;
                case "left": case "arrowleft": return 0x25;
                case "right": case "arrowright": return 0x27;
                case "pagedown": return 0x22;
                case "pageup": return 0x21;
                case "home": return 0x24;
                case "end": return 0x23;
                case "insert": return 0x2D;
            }
            if (k.Length >= 2 && k.Length <= 3 && k[0] == 'f')
            {
                int n;
                if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 12) return 0x70 + n - 1;
            }
            if (k.Length == 1 && ((k[0] >= 'a' && k[0] <= 'z') || (k[0] >= '0' && k[0] <= '9'))) return char.ToUpperInvariant(k[0]);
            return 0;
        }

        private static Dictionary<string, object> HandleScreenshot(Dictionary<string, object> p)
        {
            long hwndVal = GetLong(p, "hwnd", 0);
            if (hwndVal == 0) return Err("screenshot requires hwnd");
            IntPtr hwnd = new IntPtr(hwndVal);
            if (!Native.IsWindow(hwnd)) return Err("Invalid or closed hwnd");
            if (Native.IsIconic(hwnd)) return Err("Window is minimized; restore before screenshot");

            int maxDim = Math.Max(256, Math.Min(2048, GetInt(p, "max_dim", 1024)));
            string outFile = GetStr(p, "out_file", "");
            Native.RECT rc;
            if (!Native.GetWindowRect(hwnd, out rc)) return Err("Cannot read window bounds");
            int w = rc.Right - rc.Left;
            int h = rc.Bottom - rc.Top;
            if (w <= 0 || h <= 0) return Err("Window has empty bounds");

            var origin = new Native.POINT();
            if (!Native.ClientToScreen(hwnd, ref origin)) return Err("Cannot read window client origin");
            var meta = new ScreenshotMeta
            {
                Scale = Math.Min(1.0, (double)maxDim / Math.Max(w, h)),
                ClientOffsetX = origin.X - rc.Left,
                ClientOffsetY = origin.Y - rc.Top,
                WindowRect = rc
            };
            if (Native.IsHungAppWindow(hwnd)) return NotResponding(hwnd, "screenshot");
            int tw = Math.Max(1, (int)Math.Round(w * meta.Scale));
            int th = Math.Max(1, (int)Math.Round(h * meta.Scale));

            // GDI draws RGB pixels and can leave their alpha bytes unset.
            using (var raw = new Bitmap(w, h, PixelFormat.Format32bppRgb))
            {
                string captureMethod = "print_window";
                bool printed;
                using (var g = Graphics.FromImage(raw))
                {
                    IntPtr hdc = g.GetHdc();
                    try { printed = Native.PrintWindow(hwnd, hdc, Native.PW_RENDERFULLCONTENT); }
                    finally { g.ReleaseHdc(hdc); }
                }

                if (!printed || IsBlackFrame(raw))
                {
                    if (!Native.IsWindow(hwnd)) return Err("Window closed during screenshot");
                    if (Native.IsIconic(hwnd)) return Err("Window minimized during screenshot");
                    Native.RECT visBounds;
                    if (!Native.GetVisibleWindowRect(hwnd, out visBounds)) return Err("Cannot read window bounds");
                    var gate = CheckDesktopGate(hwnd, visBounds, true);
                    if (gate != null)
                        return GateRefusal("PrintWindow returned black/failed; BitBlt fallback (would capture another window)", gate, false, false);
                    if (!CopyDesktopPixels(raw, rc, visBounds)) return Err("PrintWindow produced no usable image and BitBlt failed");
                    captureMethod = "bitblt_fallback";
                }

                var result = new Dictionary<string, object>
                {
                    { "ok", true }, { "orig_width", w }, { "orig_height", h }, { "width", tw }, { "height", th },
                    { "scale", meta.Scale }, { "client_offset_x", meta.ClientOffsetX },
                    { "client_offset_y", meta.ClientOffsetY }, { "capture_method", captureMethod }
                };

                Bitmap finalBmp = raw;
                try
                {
                    if (meta.Scale < 1.0)
                    {
                        finalBmp = new Bitmap(tw, th, PixelFormat.Format32bppRgb);
                        using (var g = Graphics.FromImage(finalBmp))
                        {
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.DrawImage(raw, 0, 0, tw, th);
                        }
                    }
                    if (!string.IsNullOrWhiteSpace(outFile))
                    {
                        string dir = Path.GetDirectoryName(outFile);
                        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                        finalBmp.Save(outFile, ImageFormat.Png);
                        result["file"] = outFile;
                    }
                    else
                    {
                        using (var ms = new MemoryStream())
                        {
                            finalBmp.Save(ms, ImageFormat.Png);
                            result["base64"] = Convert.ToBase64String(ms.ToArray());
                        }
                    }
                }
                finally
                {
                    if (!ReferenceEquals(finalBmp, raw)) finalBmp.Dispose();
                }
                ScreenshotByHwnd[hwndVal] = meta;
                return result;
            }
        }

        private static bool IsBlackFrame(Bitmap image)
        {
            for (int row = 0; row < 4; row++)
            {
                for (int col = 0; col < 4; col++)
                {
                    var pixel = image.GetPixel((2 * col + 1) * image.Width / 8, (2 * row + 1) * image.Height / 8);
                    if (pixel.A != 0 && (pixel.R != 0 || pixel.G != 0 || pixel.B != 0)) return false;
                }
            }
            return true;
        }

        private static bool IsKnownTransparentOverlay(IntPtr hwnd)
        {
            if ((Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) == 0) return false;
            var sb = new StringBuilder(128);
            Native.GetWindowText(hwnd, sb, sb.Capacity);
            string title = sb.ToString();
            return title.StartsWith("Cua.AgentCursorOverlay", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(title, "NVIDIA GeForce Overlay", StringComparison.OrdinalIgnoreCase);
        }

        // Desktop pixels at `bounds` are provably this window's (and real-mouse input lands on it) only when it is a
        // visible top-level window, fully on ONE monitor (the agent monitor when one is configured), and no visible
        // window above it in z-order overlaps it. Returns null when clear, else why (+ covering windows + a fix).
        private static GateResult CheckDesktopGate(IntPtr hwnd, Native.RECT bounds, bool wantSuggestion)
        {
            var g = new GateResult();
            if (bounds.Right <= bounds.Left || bounds.Bottom <= bounds.Top || !Native.IsWindowVisible(hwnd) ||
                Native.IsIconic(hwnd) || Native.IsCloaked(hwnd) || Native.GetAncestor(hwnd, Native.GA_ROOT) != hwnd)
            {
                g.Code = "not_visible";
                g.Reason = "target is minimized, hidden, cloaked, empty or not a top-level window";
                return g;
            }
            Native.RECT current;
            if (!Native.GetVisibleWindowRect(hwnd, out current) || current.Left != bounds.Left || current.Top != bounds.Top ||
                current.Right != bounds.Right || current.Bottom != bounds.Bottom)
            {
                g.Code = "moved";
                g.Reason = "target window moved during the check; retry";
                return g;
            }

            MonitorDesc here = MonitorOfRect(bounds);
            if (AgentDevice != null)
            {
                var agent = AgentMonitor();
                if (agent == null)
                {
                    g.Code = "off_monitor";
                    g.Reason = "agent monitor " + AgentDevice + " is not connected (see win_list `monitors`)";
                    return g;
                }
                g.Monitor = agent;
                if (!RectContains(agent.Bounds, bounds))
                {
                    g.Code = "off_monitor";
                    g.Reason = "target is not fully on the agent monitor " + agent.Device +
                        (here != null && here.Device != agent.Device ? " (it is on " + here.Device + ")" : " (it crosses the monitor edge)");
                }
            }
            else
            {
                g.Monitor = here;
                if (here == null || !RectContains(here.Bounds, bounds))
                {
                    g.Code = "off_monitor";
                    g.Reason = "target is not fully on one monitor" + (here != null ? " (it crosses the edge of " + here.Device + ")" : "");
                }
            }

            // Walk everything above the target in z-order: overlapping ones cover it; all of them on the monitor
            // constrain where a clear frame could be suggested.
            var aboveOnMonitor = new List<Native.RECT>();
            var visited = new HashSet<IntPtr>();
            for (IntPtr above = Native.GetWindow(hwnd, Native.GW_HWNDPREV); above != IntPtr.Zero;
                above = Native.GetWindow(above, Native.GW_HWNDPREV))
            {
                if (above == hwnd || !visited.Add(above))
                {
                    g.Code = g.Code ?? "moved";
                    g.Reason = g.Reason ?? "z-order changed during the check; retry";
                    return g;
                }
                if (Native.IsIconic(above) || !Native.IsWindowVisible(above) || Native.IsCloaked(above) ||
                    IsKnownTransparentOverlay(above)) continue;
                Native.RECT r;
                if (!Native.GetVisibleWindowRect(above, out r) || r.Right <= r.Left || r.Bottom <= r.Top) continue;
                if (g.Monitor != null && RectsOverlap(r, g.Monitor.Bounds)) aboveOnMonitor.Add(r);
                if (!RectsOverlap(r, bounds)) continue;
                bool topmost = IsTopmost(above);
                if (topmost) g.AnyTopmostCover = true; else g.AnyNormalCover = true;
                if (g.Covering.Count < 12)
                {
                    var cls = new StringBuilder(64);
                    Native.GetClassName(above, cls, cls.Capacity);
                    g.Covering.Add(new Dictionary<string, object>
                    {
                        { "hwnd", above.ToInt64() }, { "exe", ExeNameOf(above) }, { "title", TitleOf(above) },
                        { "class", cls.ToString() }, { "rect", RectDict(r) }, { "topmost", topmost }
                    });
                }
            }
            if (g.Code == null && (g.AnyTopmostCover || g.AnyNormalCover))
            {
                g.Code = "occluded";
                var names = new List<string>();
                foreach (var c in g.Covering)
                {
                    if (names.Count >= 5) { names.Add("..."); break; }
                    var rr = (Dictionary<string, object>)c["rect"];
                    names.Add(c["exe"] + " '" + c["title"] + "' [hwnd " + c["hwnd"] + (Equals(c["topmost"], true) ? ", topmost" : "") +
                        "] at " + rr["x"] + "," + rr["y"] + " " + rr["width"] + "x" + rr["height"]);
                }
                g.Reason = "target is covered by " + g.Covering.Count + " window(s) above it: " + string.Join("; ", names);
            }
            if (g.Code == null) return null;
            if (wantSuggestion && g.Monitor != null && (g.Code == "occluded" || g.Code == "off_monitor"))
                g.Suggest = SuggestClearFrame(hwnd, bounds, g.Monitor, aboveOnMonitor);
            return g;
        }

        // A set_frame rect on `mon` that no window above the target overlaps: same size nearest the current spot if
        // possible, else the largest clear area (>= 400x300). In set_frame (window rect) coordinates.
        private static Dictionary<string, object> SuggestClearFrame(IntPtr hwnd, Native.RECT vis, MonitorDesc mon, List<Native.RECT> obstacles)
        {
            Native.RECT work = mon.Work;
            var obst = new List<Native.RECT>();
            foreach (var o in obstacles) if (RectsOverlap(o, work)) obst.Add(o);
            Func<Native.RECT, bool> clear = r =>
            {
                if (!RectContains(work, r)) return false;
                foreach (var o in obst) if (RectsOverlap(o, r)) return false;
                return true;
            };
            // The machine's park frame, when it is on this monitor and clear, is the natural answer.
            if (ParkFrame.HasValue && RectContains(mon.Bounds, ParkFrame.Value))
            {
                var pf = ParkFrame.Value;
                var pfVis = new Native.RECT { Left = pf.Left + 8, Top = pf.Top, Right = pf.Right - 8, Bottom = pf.Bottom - 8 };
                if (clear(pfVis))
                    return new Dictionary<string, object>
                    {
                        { "action", "set_frame" }, { "x", pf.Left }, { "y", pf.Top }, { "width", pf.Right - pf.Left },
                        { "height", pf.Bottom - pf.Top }, { "why", "the machine's park frame on " + mon.Device + " is clear; take a new win_screenshot after moving" }
                    };
            }
            int w = Math.Min(vis.Right - vis.Left, work.Right - work.Left);
            int h = Math.Min(vis.Bottom - vis.Top, work.Bottom - work.Top);
            var xs = new List<int> { work.Left, work.Right - w, vis.Left };
            var ys = new List<int> { work.Top, work.Bottom - h, vis.Top };
            foreach (var o in obst) { xs.Add(o.Right); xs.Add(o.Left - w); ys.Add(o.Bottom); ys.Add(o.Top - h); }
            Native.RECT? best = null;
            long bestDist = long.MaxValue;
            foreach (int x in xs)
                foreach (int y in ys)
                {
                    var r = new Native.RECT { Left = x, Top = y, Right = x + w, Bottom = y + h };
                    if (!clear(r)) continue;
                    long dist = (long)(x - vis.Left) * (x - vis.Left) + (long)(y - vis.Top) * (y - vis.Top);
                    if (dist < bestDist) { bestDist = dist; best = r; }
                }
            if (!best.HasValue)
            {
                var ls = new List<int> { work.Left };
                var rs = new List<int> { work.Right };
                var ts = new List<int> { work.Top };
                var bs = new List<int> { work.Bottom };
                foreach (var o in obst) { ls.Add(o.Right); rs.Add(o.Left); ts.Add(o.Bottom); bs.Add(o.Top); }
                long bestArea = 0;
                foreach (int l in ls) foreach (int rr in rs)
                {
                    if (rr - l < 400) continue;
                    foreach (int t in ts) foreach (int b in bs)
                    {
                        if (b - t < 300) continue;
                        long area = (long)(rr - l) * (b - t);
                        if (area <= bestArea) continue;
                        var r = new Native.RECT { Left = l, Top = t, Right = rr, Bottom = b };
                        if (!clear(r)) continue;
                        bestArea = area;
                        best = r;
                    }
                }
            }
            if (!best.HasValue) return null;
            // Visible (DWM) bounds -> SetWindowPos bounds: add back the invisible resize borders.
            Native.RECT wr;
            if (!Native.GetWindowRect(hwnd, out wr)) wr = vis;
            int dl = vis.Left - wr.Left, dt = vis.Top - wr.Top, dr = wr.Right - vis.Right, db = wr.Bottom - vis.Bottom;
            var f = best.Value;
            return new Dictionary<string, object>
            {
                { "action", "set_frame" }, { "x", f.Left - dl }, { "y", f.Top - dt },
                { "width", (f.Right - f.Left) + dl + dr }, { "height", (f.Bottom - f.Top) + dt + db },
                { "why", "clear of every window above the target on " + mon.Device + " (inside its work area); take a new win_screenshot after moving" }
            };
        }

        private static Dictionary<string, object> GateRefusal(string what, GateResult g, bool raised, bool canRaise = true)
        {
            var d = ErrCode(g.Code, what + " refused: " + g.Reason +
                (raised ? (g.AnyTopmostCover
                    ? " (even after raise:true lifted it above normal windows: topmost windows cannot be out-raised; move it with the suggested set_frame)"
                    : " (even after raise:true; Windows did not let it rise)") : ""));
            if (g.Monitor != null) d["monitor"] = g.Monitor.Device;
            if (g.Covering.Count > 0) d["covering"] = g.Covering;
            var next = new List<object>();
            if (g.Suggest != null) next.Add(g.Suggest);
            if (canRaise && g.Code == "occluded" && g.AnyNormalCover && !g.AnyTopmostCover && !raised)
                next.Add(new Dictionary<string, object>
                {
                    { "raise", true },
                    { "why", "add raise:true to the burst step: lifts the target above normal windows without activating it, then restores its z-order" }
                });
            if (next.Count > 0) d["next"] = next;
            return d;
        }

        // Temporarily lift a window to the top of the normal (non-topmost) z-order band without activating it,
        // then put it back below every visible window that was above it before.
        private sealed class ZOrderLift
        {
            private const uint F = Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE;
            private IntPtr _hwnd;
            private List<IntPtr> _above; // visible windows above the target before the lift (its own owned windows excluded)
            public string Method = "hwnd_top";

            private static bool OwnedBy(IntPtr w, IntPtr owner)
            {
                for (IntPtr o = Native.GetWindow(w, 4 /* GW_OWNER */); o != IntPtr.Zero; o = Native.GetWindow(o, 4))
                    if (o == owner) return true;
                return false;
            }

            private static bool Counts(IntPtr w, IntPtr target)
            {
                return Native.IsWindowVisible(w) && !Native.IsCloaked(w) && !OwnedBy(w, target);
            }

            private static bool NormalWindowAboveOverlaps(IntPtr hwnd)
            {
                Native.RECT me;
                if (!Native.GetVisibleWindowRect(hwnd, out me)) return false;
                for (IntPtr w = Native.GetWindow(hwnd, Native.GW_HWNDPREV); w != IntPtr.Zero; w = Native.GetWindow(w, Native.GW_HWNDPREV))
                {
                    if (!Counts(w, hwnd) || IsTopmost(w) || Native.IsIconic(w) || IsKnownTransparentOverlay(w)) continue;
                    Native.RECT r;
                    if (Native.GetVisibleWindowRect(w, out r) && RectsOverlap(r, me)) return true;
                }
                return false;
            }

            public static ZOrderLift Raise(IntPtr hwnd)
            {
                var z = new ZOrderLift { _hwnd = hwnd, _above = new List<IntPtr>() };
                for (IntPtr w = Native.GetWindow(hwnd, Native.GW_HWNDPREV); w != IntPtr.Zero; w = Native.GetWindow(w, Native.GW_HWNDPREV))
                    if (Counts(w, hwnd)) z._above.Add(w);
                Native.SetWindowPos(hwnd, IntPtr.Zero /* HWND_TOP */, 0, 0, 0, 0, F);
                if (!IsTopmost(hwnd) && NormalWindowAboveOverlaps(hwnd))
                {
                    // HWND_TOP can be ignored (e.g. below the foreground window): topmost on/off lands on top of the band.
                    Native.SetWindowPos(hwnd, new IntPtr(-1) /* HWND_TOPMOST */, 0, 0, 0, 0, F);
                    Native.SetWindowPos(hwnd, new IntPtr(-2) /* HWND_NOTOPMOST */, 0, 0, 0, 0, F);
                    z.Method = "topmost_toggle";
                }
                return z;
            }

            private static Dictionary<IntPtr, int> Ranks(IntPtr any)
            {
                var ranks = new Dictionary<IntPtr, int>();
                int i = 0;
                for (IntPtr w = Native.GetWindow(any, 0 /* GW_HWNDFIRST */); w != IntPtr.Zero && i < 100000; w = Native.GetWindow(w, 2 /* GW_HWNDNEXT */))
                    ranks[w] = i++;
                return ranks;
            }

            // True when every window that was above it (and still exists and is visible) is above it again.
            public bool Restore()
            {
                if (!Native.IsWindow(_hwnd)) return false;
                var still = _above.FindAll(w => Native.IsWindow(w) && Native.IsWindowVisible(w));
                if (still.Count == 0) return true; // it was already the top window
                var ranks = Ranks(_hwnd);
                IntPtr anchor = IntPtr.Zero;
                int lowest = -1;
                foreach (var w in still)
                {
                    int r;
                    if (ranks.TryGetValue(w, out r) && r > lowest) { lowest = r; anchor = w; }
                }
                if (anchor == IntPtr.Zero) return false;
                if (IsTopmost(anchor) && !IsTopmost(_hwnd)) Native.SetWindowPos(_hwnd, IntPtr.Zero, 0, 0, 0, 0, F); // top of normal band
                else Native.SetWindowPos(_hwnd, anchor, 0, 0, 0, 0, F);
                ranks = Ranks(_hwnd);
                int mine;
                if (!ranks.TryGetValue(_hwnd, out mine)) return false;
                foreach (var w in still)
                {
                    int r;
                    if (ranks.TryGetValue(w, out r) && r > mine) return false;
                }
                return true;
            }
        }

        private static bool CopyDesktopPixels(Bitmap image, Native.RECT winBounds, Native.RECT visBounds)
        {
            IntPtr desktop = Native.GetDC(IntPtr.Zero);
            if (desktop == IntPtr.Zero) return false;
            try
            {
                int dx = Math.Max(0, visBounds.Left - winBounds.Left);
                int dy = Math.Max(0, visBounds.Top - winBounds.Top);
                int cw = Math.Min(image.Width - dx, visBounds.Right - visBounds.Left);
                int ch = Math.Min(image.Height - dy, visBounds.Bottom - visBounds.Top);
                if (cw <= 0 || ch <= 0) return false;
                using (var g = Graphics.FromImage(image))
                {
                    g.Clear(Color.Black);
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        return Native.BitBlt(hdc, dx, dy, cw, ch,
                            desktop, visBounds.Left, visBounds.Top, Native.SRCCOPY);
                    }
                    finally { g.ReleaseHdc(hdc); }
                }
            }
            finally { Native.ReleaseDC(IntPtr.Zero, desktop); }
        }
    }

    // Foreground-change tracer for live tests (--fg-trace). Prints JSON lines:
    //   ready / fg (src hook|poll) / mark / stopped. Reads "mark <label>" and "stop" on stdin.
    // tick = GetTickCount clock (hook dwmsEventTime, ~10-16 ms resolution); sw = Stopwatch ms (fine clock).
    internal static class FgTrace
    {
        private const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
        private const uint WINEVENT_OUTOFCONTEXT = 0x0000;
        private const uint WINEVENT_SKIPOWNPROCESS = 0x0002;
        private const uint WM_QUIT = 0x0012;
        private const double PollGraceMs = 50.0; // poll reports a change only if the hook has not within this window

        private delegate void WinEventDelegate(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);

        [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmod, WinEventDelegate proc, uint pid, uint tid, uint flags);
        [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32.dll")] private static extern int GetMessage(out Native.MSG msg, IntPtr hwnd, uint first, uint last);
        [DllImport("user32.dll")] private static extern bool TranslateMessage(ref Native.MSG msg);
        [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref Native.MSG msg);
        [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint tid, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int InternalGetWindowText(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("kernel32.dll")] private static extern uint GetTickCount();
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);
        [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint ms);

        private static readonly object OutLock = new object();
        private static readonly Stopwatch Sw = new Stopwatch();
        private static WinEventDelegate HookProc; // static: never collected while the hook is live
        private static IntPtr LastReported = IntPtr.Zero; // last foreground hwnd printed by any source (under OutLock)
        private static long HookSeq; // hook events seen (under OutLock)
        private static volatile bool Stopping;
        private static uint HookThreadId;

        public static int Run()
        {
            Sw.Start();
            timeBeginPeriod(1);
            try
            {
                var hooked = new ManualResetEvent(false);
                IntPtr hook = IntPtr.Zero;
                var hookThread = new Thread(() =>
                {
                    HookThreadId = GetCurrentThreadId();
                    Native.MSG m;
                    Native.PeekMessage(out m, IntPtr.Zero, 0, 0, 0); // create the message queue before PostThreadMessage can target it
                    HookProc = OnEvent;
                    hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, HookProc, 0, 0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
                    hooked.Set();
                    while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0)
                    {
                        TranslateMessage(ref m);
                        DispatchMessage(ref m);
                    }
                    if (hook != IntPtr.Zero) UnhookWinEvent(hook);
                });
                hookThread.IsBackground = true;
                hookThread.Priority = ThreadPriority.AboveNormal;
                hookThread.Start();
                hooked.WaitOne();
                if (hook == IntPtr.Zero)
                {
                    Emit("{\"ev\":\"error\",\"error\":\"SetWinEventHook failed\"}");
                    return 1;
                }

                IntPtr fg0 = Native.GetForegroundWindow();
                uint pid0 = 0;
                if (fg0 != IntPtr.Zero) Native.GetWindowThreadProcessId(fg0, out pid0);
                lock (OutLock)
                {
                    LastReported = fg0;
                    WriteLine("{\"ev\":\"ready\",\"tick\":" + GetTickCount() + ",\"sw\":" + SwMs(Sw.Elapsed.TotalMilliseconds)
                        + ",\"fg\":" + fg0.ToInt64() + ",\"pid\":" + pid0 + ",\"self\":" + Process.GetCurrentProcess().Id + "}");
                }

                var pollThread = new Thread(PollLoop);
                pollThread.IsBackground = true;
                pollThread.Priority = ThreadPriority.AboveNormal;
                pollThread.Start();

                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    if (line == "stop") break;
                    if (line == "mark" || line.StartsWith("mark ", StringComparison.Ordinal))
                    {
                        string label = line.Length > 5 ? line.Substring(5) : "";
                        uint tick = GetTickCount();
                        double sw = Sw.Elapsed.TotalMilliseconds;
                        Emit("{\"ev\":\"mark\",\"label\":" + JsStr(label) + ",\"tick\":" + tick + ",\"sw\":" + SwMs(sw) + "}");
                    }
                }

                Thread.Sleep(200); // drain late hook events
                Stopping = true;
                pollThread.Join(500);
                PostThreadMessage(HookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                hookThread.Join(500);
                Emit("{\"ev\":\"stopped\",\"sw\":" + SwMs(Sw.Elapsed.TotalMilliseconds) + "}");
                return 0;
            }
            finally { timeEndPeriod(1); }
        }

        private static void OnEvent(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
        {
            double sw = Sw.Elapsed.TotalMilliseconds;
            string body = Describe(hwnd);
            lock (OutLock)
            {
                HookSeq++;
                LastReported = hwnd;
                WriteLine("{\"ev\":\"fg\",\"src\":\"hook\",\"tick\":" + time + ",\"sw\":" + SwMs(sw) + body + "}");
            }
        }

        private static void PollLoop()
        {
            IntPtr lastSeen = Native.GetForegroundWindow();
            IntPtr pending = IntPtr.Zero;
            double pendingSw = 0;
            uint pendingTick = 0;
            long pendingSeq = 0;
            double next = Sw.Elapsed.TotalMilliseconds;
            while (!Stopping)
            {
                next += 3.0;
                double now = Sw.Elapsed.TotalMilliseconds;
                if (next > now) Thread.Sleep(Math.Max(0, (int)(next - now)));
                else next = now; // fell behind: do not burst
                IntPtr fg = Native.GetForegroundWindow();
                double t = Sw.Elapsed.TotalMilliseconds;
                // Compare with what was last REPORTED, not only with the last poll value: a hook event for an
                // activation Windows never applied (or undid within one poll) leaves LastReported wrong while
                // GetForegroundWindow never changes, and only this comparison corrects it.
                lock (OutLock)
                {
                    if (fg == LastReported) pending = IntPtr.Zero;
                    else if (fg != lastSeen || pending != fg || HookSeq != pendingSeq)
                    {
                        pending = fg; pendingSw = t; pendingTick = GetTickCount(); pendingSeq = HookSeq;
                    }
                }
                lastSeen = fg;
                if (pending != IntPtr.Zero && t - pendingSw >= PollGraceMs)
                {
                    IntPtr p = pending;
                    pending = IntPtr.Zero;
                    string body = Describe(p);
                    lock (OutLock)
                    {
                        // The hook reported nothing since the poll saw this change, and it is still unreported: a missed event.
                        if (HookSeq == pendingSeq && LastReported != p)
                        {
                            LastReported = p;
                            WriteLine("{\"ev\":\"fg\",\"src\":\"poll\",\"tick\":" + pendingTick + ",\"sw\":" + SwMs(pendingSw)
                                + ",\"emit_sw\":" + SwMs(Sw.Elapsed.TotalMilliseconds) + body + "}");
                        }
                    }
                }
            }
        }

        private static string Describe(IntPtr hwnd)
        {
            uint pid = 0;
            if (hwnd != IntPtr.Zero) Native.GetWindowThreadProcessId(hwnd, out pid);
            string exe = "";
            if (pid != 0)
            {
                try { exe = Path.GetFileName(Native.GetExePath(pid)); } catch { exe = ""; }
            }
            var sb = new StringBuilder(512);
            if (hwnd != IntPtr.Zero) InternalGetWindowText(hwnd, sb, sb.Capacity); // does not send WM_GETTEXT, so a hung window cannot block
            return ",\"hwnd\":" + hwnd.ToInt64() + ",\"pid\":" + pid + ",\"exe\":" + JsStr(exe) + ",\"title\":" + JsStr(sb.ToString());
        }

        private static string SwMs(double ms)
        {
            return Math.Round(ms, 2).ToString("0.##", CultureInfo.InvariantCulture);
        }

        private static string JsStr(string s)
        {
            var sb = new StringBuilder(s.Length + 2);
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static void Emit(string json)
        {
            lock (OutLock) WriteLine(json);
        }

        private static void WriteLine(string json) // caller holds OutLock
        {
            Console.Out.Write(json + "\n");
            Console.Out.Flush();
        }
    }
}
