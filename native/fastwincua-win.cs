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
        public const uint GW_ENABLEDPOPUP = 6;
        public const uint GA_ROOT = 2;
        public const uint GA_ROOTOWNER = 3;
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
        [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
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
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
        public static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);
        [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint first, uint last, uint remove);
        [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr hwnd);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateFileMapping(IntPtr file, IntPtr attrs, uint protect, uint sizeHigh, uint sizeLow, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr MapViewOfFile(IntPtr map, uint access, uint offHigh, uint offLow, UIntPtr bytes);
        [DllImport("kernel32.dll")] public static extern ulong GetTickCount64();
        [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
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

        // DWMWA_EXTENDED_FRAME_BOUNDS is always in physical pixels, but this worker runs system-DPI-aware, so on a
        // monitor whose DPI differs from the system DPI every other rect (GetWindowRect, burst points) is scaled.
        // The DWM rect is mapped into this thread's space through the window rect read both ways; equal rects
        // (same DPI, or a per-monitor-aware caller) return it unchanged. Found by tests/live-swarm.mjs: a burst in
        // the bottom park slot on a 100% monitor (system 125%) was refused point_outside.
        public static bool GetVisibleWindowRect(IntPtr hwnd, out RECT rect)
        {
            try
            {
                RECT dwm;
                if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out dwm, Marshal.SizeOf(typeof(RECT))) == 0)
                {
                    rect = dwm;
                    RECT win, phys;
                    if (!GetWindowRect(hwnd, out win) || !GetPhysicalWindowRect(hwnd, out phys)) return true;
                    rect = MapPhysicalRect(dwm, phys, win);
                    return true;
                }
            }
            catch { }
            return GetWindowRect(hwnd, out rect);
        }

        [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

        internal static bool GetPhysicalWindowRect(IntPtr hwnd, out RECT rect)
        {
            rect = new RECT();
            IntPtr old;
            try { old = SetThreadDpiAwarenessContext(new IntPtr(-4)); } // PER_MONITOR_AWARE_V2
            catch (EntryPointNotFoundException) { return false; }
            if (old == IntPtr.Zero) return false;
            try { return GetWindowRect(hwnd, out rect); }
            finally { SetThreadDpiAwarenessContext(old); }
        }

        // `r` (physical) mapped into the space of `win`, the same window's rect that `phys` is in physical pixels.
        internal static RECT MapPhysicalRect(RECT r, RECT phys, RECT win)
        {
            if (phys.Left == win.Left && phys.Top == win.Top && phys.Right == win.Right && phys.Bottom == win.Bottom) return r;
            int pw = phys.Right - phys.Left, ph = phys.Bottom - phys.Top;
            if (pw <= 0 || ph <= 0) return r;
            double sx = (double)(win.Right - win.Left) / pw, sy = (double)(win.Bottom - win.Top) / ph;
            return new RECT
            {
                Left = win.Left + (int)Math.Round((r.Left - phys.Left) * sx),
                Top = win.Top + (int)Math.Round((r.Top - phys.Top) * sy),
                Right = win.Right + (int)Math.Round((r.Right - phys.Right) * sx),
                Bottom = win.Bottom + (int)Math.Round((r.Bottom - phys.Bottom) * sy)
            };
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
            return ResolvePid(pid, UwpAppPid(hwnd));
        }

        // The hosted app's pid when a UWP frame resolves to one, else the window's own (raw) pid.
        public static uint ResolvePid(uint rawPid, uint uwpPid)
        {
            return uwpPid != 0 ? uwpPid : rawPid;
        }

        // A UWP frame whose hosted app cannot be resolved right now (its CoreWindow is detached while the app is
        // minimized or suspended): ResolvedWindowPid falls back to ApplicationFrameHost's pid for it.
        public static bool IsUnresolvedUwpFrame(IntPtr hwnd)
        {
            var cls = new StringBuilder(64);
            GetClassName(hwnd, cls, cls.Capacity);
            return cls.ToString() == "ApplicationFrameWindow" && UwpAppPid(hwnd) == 0;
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
                string body = sb.ToString();
                RemoveStaleTemps(file);
                try { if (File.Exists(file) && File.ReadAllText(file) == body) return; } catch (IOException) { }
                string tmp = file + "." + Process.GetCurrentProcess().Id + ".tmp";
                try
                {
                    File.WriteAllText(tmp, body);
                    if (File.Exists(file)) File.Replace(tmp, file, null); else File.Move(tmp, file);
                }
                finally { File.Delete(tmp); } // another worker held the file: keep its copy, leave no temp behind
            }
            catch { }
        }

        // Temps of workers that died (or lost the swap) before cleaning up. A minute old = no writer is still using it.
        private static void RemoveStaleTemps(string file)
        {
            foreach (string t in Directory.GetFiles(Path.GetDirectoryName(file), Path.GetFileName(file) + ".*.tmp"))
            {
                try { if (DateTime.UtcNow - File.GetLastWriteTimeUtc(t) > TimeSpan.FromMinutes(1)) File.Delete(t); } catch { }
            }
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
        public int MaxDim; // requested size: win_act's after picture reuses it, so one window's pictures share a scale
        public int ClientOffsetX;
        public int ClientOffsetY;
        public Native.RECT WindowRect; // window rect at capture time (screenshot coords are only valid while it holds)
    }

    internal sealed class MonitorDesc
    {
        public IntPtr Handle;
        public string Device;   // short form, e.g. "DISPLAY2"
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

    // Swarm plan step 3: a small named shared-memory block of Int64 slots. Slot 0 is a sequence counter: the writer
    // (always under the RealPointer lock) makes it odd before writing and even after, so a reader without the lock
    // retries while it is odd or changed during the read.
    internal sealed class SeqBlock
    {
        private readonly IntPtr _view;
        public readonly int Slots;

        public SeqBlock(string name, int slots)
        {
            Slots = slots;
            IntPtr map = Native.CreateFileMapping(new IntPtr(-1), IntPtr.Zero, 0x04 /* PAGE_READWRITE */, 0, (uint)(8 * (slots + 1)), name);
            if (map == IntPtr.Zero) throw new InvalidOperationException("CreateFileMapping " + name + " failed (" + Marshal.GetLastWin32Error() + ")");
            _view = Native.MapViewOfFile(map, 0x0006 /* FILE_MAP_READ | FILE_MAP_WRITE */, 0, 0, UIntPtr.Zero);
            if (_view == IntPtr.Zero) throw new InvalidOperationException("MapViewOfFile " + name + " failed (" + Marshal.GetLastWin32Error() + ")");
        }

        public long[] Read()
        {
            var v = new long[Slots];
            for (int tries = 0; tries < 2000; tries++)
            {
                long s1 = Marshal.ReadInt64(_view, 0);
                if ((s1 & 1) != 0) { Thread.SpinWait(20); continue; }
                Thread.MemoryBarrier();
                for (int i = 0; i < Slots; i++) v[i] = Marshal.ReadInt64(_view, 8 * (i + 1));
                Thread.MemoryBarrier();
                if (Marshal.ReadInt64(_view, 0) == s1) return v;
            }
            return new long[Slots]; // a writer died mid-write: read as empty until the next write
        }

        public void Write(long[] v)
        {
            long s = Marshal.ReadInt64(_view, 0);
            if ((s & 1) != 0) s++; // a writer died mid-write
            Marshal.WriteInt64(_view, 0, s + 1);
            Thread.MemoryBarrier();
            for (int i = 0; i < Slots; i++) Marshal.WriteInt64(_view, 8 * (i + 1), v[i]);
            Thread.MemoryBarrier();
            Marshal.WriteInt64(_view, 0, s + 2);
        }
    }

    // Swarm plan step 3: the one real cursor, taken in turns by every FastWinCUA worker on this desktop.
    // `RealPointer` is a named mutex (re-entrant on its owning thread); `PointerHolder` and `LastBurst` are the shared
    // blocks. The name prefix is a parameter so --selftest runs on private names.
    internal sealed class PointerState
    {
        // PointerHolder slots. "cur" = the holder now (meaningful while ACTIVE); "prev" = the last burst that sent input.
        // GEN counts holder acquires (the current or latest burst's generation); USER_GEN is the latest generation
        // whose burst ended user_intervened.
        public const int H_LABEL = 0, H_PID = 1, H_END = 2, H_BUTTON = 3, H_ACTIVE = 4, H_CUR_ROOT = 5, H_CUR_BASE = 6,
            H_CUR_ADOPT = 7, H_PREV_ROOT = 8, H_PREV_BASE = 9, H_PREV_ADOPT = 10, H_GEN = 11, H_PREV_GEN = 12,
            H_USER_GEN = 13, H_SLOTS = 14;
        // LastBurst slots. GEN = the generation of the burst that published the record.
        public const int L_VALID = 0, L_TICK = 1, L_X = 2, L_Y = 3, L_FG = 4, L_GEN = 5, L_SLOTS = 6;
        // An ACTIVE flag this far past its holder's expected end belongs to a holder that died (unlocked readers only).
        public const long StaleActiveMs = 3000;

        private static readonly long MyPid = Process.GetCurrentProcess().Id;
        public readonly Mutex Lock;
        public readonly SeqBlock Holder, Last;
        private int _ownerThread, _depth;
        private bool _outerHolder;
        private long[] _h; // the owner's working copy of the holder block

        public PointerState(string prefix)
        {
            Lock = new Mutex(false, prefix + "RealPointer");
            Holder = new SeqBlock(prefix + "PointerHolder", H_SLOTS);
            Last = new SeqBlock(prefix + "LastBurst", L_SLOTS);
        }

        public sealed class Grant
        {
            public bool Ok, Reentrant, Abandoned, Waited;
            public long WaitedMs;
            public string BusyAgent;
            public long BusyRemainingMs = -1;
            public long WaitTick = -1;   // last-input tick when the wait began (contended + onWait only; -1 = unknown)
            public long WaitGen;         // the active holder's generation then (0 = none)
            public long BusyEndMs;       // the active holder's published expected end then (0 = none)
        }

        public bool HeldByMe { get { return _depth > 0 && _ownerThread == Thread.CurrentThread.ManagedThreadId; } }

        public static string AgentName(long[] h)
        {
            return h[H_LABEL] > 0 ? "A" + h[H_LABEL] : h[H_PID] > 0 ? "pid " + h[H_PID] : null;
        }

        // asHolder: a burst (publishes itself in the holder block); otherwise a foreground restore (lock only).
        // budget: refuse at once when the holder's published expected end is further away than waitMs.
        // onWait: read the last-input tick when a wait begins (contended path only), for a deferred hand-back.
        public Grant Acquire(int waitMs, bool asHolder, bool budget, long labelNum, long expectedMs, Action<uint> buttonUp,
            Func<uint?> onWait = null)
        {
            var g = new Grant();
            if (HeldByMe) { _depth++; g.Ok = true; g.Reentrant = true; return g; }
            var sw = Stopwatch.StartNew();
            if (!TryWait(0, g))
            {
                g.Waited = true;
                long[] h = Holder.Read();
                if (onWait != null)
                {
                    uint? t = onWait();
                    g.WaitTick = t.HasValue ? (long)t.Value : -1L;
                    if (h[H_ACTIVE] != 0) { g.WaitGen = h[H_GEN]; g.BusyEndMs = h[H_END]; }
                }
                long remaining = h[H_END] - (long)Native.GetTickCount64();
                if (budget && h[H_ACTIVE] != 0 && remaining > waitMs)
                {
                    g.BusyAgent = AgentName(h);
                    g.BusyRemainingMs = remaining;
                    return g;
                }
                bool got = TryWait(waitMs, g);
                g.WaitedMs = sw.ElapsedMilliseconds;
                if (!got) { g.BusyAgent = AgentName(Holder.Read()); return g; }
            }
            _ownerThread = Thread.CurrentThread.ManagedThreadId;
            _depth = 1;
            _outerHolder = asHolder;
            g.Ok = true;
            _h = Holder.Read();
            bool dirty = false;
            if (g.Abandoned)
            {
                // The holder died mid-burst: lift its button, and its ACTIVE flag counts as clear.
                if (_h[H_BUTTON] != 0 && buttonUp != null) buttonUp((uint)_h[H_BUTTON]);
                if (_h[H_ACTIVE] != 0 && _h[H_CUR_ROOT] != 0) MoveCurToPrev(false);
                _h[H_BUTTON] = 0;
                _h[H_ACTIVE] = 0;
                dirty = true;
            }
            if (asHolder)
            {
                _h[H_GEN]++;
                _h[H_LABEL] = labelNum;
                _h[H_PID] = MyPid;
                _h[H_END] = (long)Native.GetTickCount64() + expectedMs;
                _h[H_BUTTON] = 0;
                _h[H_ACTIVE] = 1;
                _h[H_CUR_ROOT] = _h[H_CUR_BASE] = _h[H_CUR_ADOPT] = 0;
                dirty = true;
            }
            if (dirty) Holder.Write(_h);
            return g;
        }

        private bool TryWait(int ms, Grant g)
        {
            try { return Lock.WaitOne(ms); }
            catch (AbandonedMutexException) { g.Abandoned = true; return true; }
        }

        private void MoveCurToPrev(bool adoptable)
        {
            _h[H_PREV_ROOT] = _h[H_CUR_ROOT];
            _h[H_PREV_BASE] = _h[H_CUR_BASE];
            _h[H_PREV_ADOPT] = adoptable ? 1 : 0;
            _h[H_PREV_GEN] = _h[H_GEN];
            _h[H_CUR_ROOT] = _h[H_CUR_BASE] = _h[H_CUR_ADOPT] = 0;
        }

        public void Release(Grant g)
        {
            if (g == null || !g.Ok || !HeldByMe) return;
            if (--_depth > 0) return;
            if (_outerHolder)
            {
                // ACTIVE is cleared just before release; a burst that sent input becomes the previous holder.
                if (_h[H_CUR_ROOT] != 0) MoveCurToPrev(_h[H_CUR_ADOPT] != 0);
                _h[H_ACTIVE] = 0;
                _h[H_BUTTON] = 0;
                Holder.Write(_h);
            }
            _ownerThread = 0;
            _outerHolder = false;
            Lock.ReleaseMutex();
        }

        // Owner-only writes (called under the lock by the burst that holds it).
        public void BeginInput(IntPtr targetRoot, IntPtr baseline, bool adoptable = true)
        {
            if (!HeldByMe) return;
            _h[H_CUR_ROOT] = targetRoot.ToInt64();
            _h[H_CUR_BASE] = baseline.ToInt64();
            _h[H_CUR_ADOPT] = adoptable ? 1 : 0;
            Holder.Write(_h);
            Last.Write(new long[L_SLOTS]); // invalidated right before this burst's first SendInput
        }

        public void SetButton(uint upFlag)
        {
            if (!HeldByMe || _h[H_BUTTON] == upFlag) return;
            _h[H_BUTTON] = upFlag;
            Holder.Write(_h);
        }

        public void SetAdoptable(bool adoptable)
        {
            if (!HeldByMe || (_h[H_CUR_ADOPT] != 0) == adoptable) return;
            _h[H_CUR_ADOPT] = adoptable ? 1 : 0;
            Holder.Write(_h);
        }

        public void PublishLast(uint tick, Native.POINT cursor, IntPtr fg)
        {
            if (!HeldByMe) return;
            Last.Write(new long[] { 1, tick, cursor.X, cursor.Y, fg.ToInt64(), _h[H_GEN] });
        }

        // This burst ended user_intervened: a baseline adopted from it is stale (see UserChose).
        public void MarkUserIntervened()
        {
            if (!HeldByMe || _h[H_USER_GEN] == _h[H_GEN]) return;
            _h[H_USER_GEN] = _h[H_GEN];
            Holder.Write(_h);
        }

        // The baseline rule (plan step 3, BaselineForeground): another agent's burst target in front is reported as
        // that burst's baseline. Current holder: only while ACTIVE (and adoptable). Previous holder: only if adoptable
        // and no input since its published burst. Matched by root hwnd (GA_ROOTOWNER), never by pid. Pure.
        public static IntPtr BaselineFor(IntPtr fg, IntPtr fgRoot, long[] h, long[] last, uint? tickNow, long nowMs, bool selfHolder)
        {
            long gen;
            return BaselineFor(fg, fgRoot, h, last, tickNow, nowMs, selfHolder, out gen);
        }

        // gen: the adopted holder's generation (0 = not adopted).
        public static IntPtr BaselineFor(IntPtr fg, IntPtr fgRoot, long[] h, long[] last, uint? tickNow, long nowMs, bool selfHolder,
            out long gen)
        {
            gen = 0;
            if (fg == IntPtr.Zero || fgRoot == IntPtr.Zero) return fg;
            long root = fgRoot.ToInt64();
            bool active = h[H_ACTIVE] != 0 && nowMs <= h[H_END] + StaleActiveMs;
            if (!selfHolder && active && h[H_CUR_ROOT] != 0 && h[H_CUR_ROOT] == root && h[H_CUR_ADOPT] != 0 && h[H_CUR_BASE] != 0)
            {
                gen = h[H_GEN];
                return new IntPtr(h[H_CUR_BASE]);
            }
            if (h[H_PREV_ADOPT] != 0 && h[H_PREV_ROOT] != 0 && h[H_PREV_ROOT] == root && h[H_PREV_BASE] != 0 &&
                last[L_VALID] != 0 && tickNow.HasValue && (uint)last[L_TICK] == tickNow.Value)
            {
                gen = h[H_PREV_GEN];
                return new IntPtr(h[H_PREV_BASE]);
            }
            return fg;
        }

        // Restore re-check under the lock (swarm review fix): input since `sinceTick` counts as a burst's own only when
        // the LastBurst record was published by generation `sinceGen` and still matches the tick. -1 = tick unknown.
        public static bool InputSince(long[] last, uint? tickNow, long sinceTick, long sinceGen)
        {
            if (!tickNow.HasValue || sinceTick < 0) return true;
            if (tickNow.Value == (uint)sinceTick) return false;
            return !(sinceGen > 0 && last[L_VALID] != 0 && last[L_GEN] == sinceGen && (uint)last[L_TICK] == tickNow.Value);
        }

        // The adopted holder's burst ended user_intervened: the user chose the window that was in front at adoption.
        public static bool UserChose(long[] h, long gen)
        {
            return gen > 0 && h[H_USER_GEN] == gen;
        }

        // Input is discounted as a burst's own only when tick, cursor and foreground all equal the LastBurst snapshot.
        public static bool OnlyOurLastBurst(long[] snap, uint? tick, bool haveCursor, Native.POINT cur, IntPtr baseline)
        {
            return snap != null && snap[L_VALID] != 0 && tick.HasValue && (uint)snap[L_TICK] == tick.Value && haveCursor &&
                Math.Abs(cur.X - snap[L_X]) <= 2 && Math.Abs(cur.Y - snap[L_Y]) <= 2 &&
                baseline != IntPtr.Zero && baseline.ToInt64() == snap[L_FG];
        }

        // Publish a LastBurst record only when the stroke settled cleanly, focus is back on the baseline, nothing is
        // held and no input arrived since the settled (or post-Alt) tick.
        public static bool ShouldPublish(bool settledCursorOk, string policy, IntPtr fgNow, IntPtr baseline, bool anyHeld,
            uint? tickNow, uint? tickPub)
        {
            return settledCursorOk && policy == "none" && baseline != IntPtr.Zero && fgNow == baseline && !anyHeld &&
                tickNow.HasValue && tickPub.HasValue && tickNow.Value == tickPub.Value;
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
        private const int MaxSnapshots = 16;
        private const int ActionTimeoutMs = 1500;
        private const int MaxUiaWorkers = 8;
        private static readonly ConcurrentQueue<UiaWorker> IdleUiaWorkers = new ConcurrentQueue<UiaWorker>();
        private static int _uiaWorkers;

        // No monitor is configured in the worker: placement is per call (win_open/web_open `monitor`, resolved in JS
        // to an explicit set_frame rect). The worker never assumes a monitor.

        // Agent identity (swarm plan step 1). Only a worker started with --agent (fastwincua-mcp's) claims a label:
        // the named kernel mutex Local\FastWinCUA.Agent.A{n}, held for the process lifetime. Windows frees the name
        // when the process dies, so liveness of another label is just "does its mutex still exist".
        private static string AgentLabel;           // e.g. "A1", or null (not an agent worker)
        private static Mutex AgentMutex;            // never released; kept referenced so it is not collected
        private const int MaxAgentLabels = 99;
        private const string AgentMutexPrefix = @"Local\FastWinCUA.Agent.";
        private static readonly Regex AgentLabelRe = new Regex(@"^A([1-9][0-9]?)$");

        // The wanted label (FASTWINCUA_AGENT, or the label before a worker restart) if free, else the lowest free one.
        private static string ClaimAgentLabel(string wanted)
        {
            var order = new List<int>();
            var m = AgentLabelRe.Match((wanted ?? "").Trim().ToUpperInvariant());
            if (m.Success) order.Add(int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture));
            for (int n = 1; n <= MaxAgentLabels; n++) if (!order.Contains(n)) order.Add(n);
            foreach (int n in order)
            {
                string label = "A" + n.ToString(CultureInfo.InvariantCulture);
                try
                {
                    bool created;
                    var mx = new Mutex(true, AgentMutexPrefix + label, out created);
                    if (created) { AgentMutex = mx; return label; }
                    mx.Dispose();
                }
                catch (UnauthorizedAccessException) { } // held by a process we cannot open: taken
            }
            return null;
        }

        // Another agent's label is live while its mutex exists. The handle is disposed at once.
        private static bool AgentLabelLive(string label)
        {
            if (label == null || !AgentLabelRe.IsMatch(label)) return false;
            if (label == AgentLabel) return true;
            try
            {
                Mutex mx;
                if (!Mutex.TryOpenExisting(AgentMutexPrefix + label, out mx)) return false;
                mx.Dispose();
                return true;
            }
            catch (UnauthorizedAccessException) { return true; } // exists, just not openable by us
        }

        private static long AgentLabelNum()
        {
            var m = AgentLabelRe.Match(AgentLabel ?? "");
            return m.Success ? long.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) : 0;
        }

        // Swarm plan step 3: the shared real-pointer lock and its blocks, opened on first use.
        private static PointerState _pointer;
        private static readonly object PointerInitLock = new object();
        private static PointerState Pointer
        {
            get
            {
                if (_pointer == null)
                    lock (PointerInitLock) { if (_pointer == null) _pointer = new PointerState(@"Local\FastWinCUA."); }
                return _pointer;
            }
        }

        private static IntPtr RootOwner(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return hwnd;
            IntPtr root = Native.GetAncestor(hwnd, Native.GA_ROOTOWNER);
            return root == IntPtr.Zero ? hwnd : root;
        }

        // One rule for every baseline capture (acts, launches, web guards): see PointerState.BaselineFor. selfHolder:
        // the burst that holds the lock reads its own baseline with the previous-holder rule only.
        private static IntPtr BaselineForeground(IntPtr fg, bool selfHolder = false)
        {
            Adoption adopt;
            return BaselineForeground(fg, out adopt, selfHolder);
        }

        // An adopted baseline carries the holder generation it came from, the tick then and the raw foreground, so
        // the restore can re-check it under the lock (swarm review fix). Null when the baseline is the foreground.
        private sealed class Adoption
        {
            public long Gen, Tick;   // Tick -1 = unknown
            public IntPtr Raw;
        }

        private static IntPtr BaselineForeground(IntPtr fg, out Adoption adopt, bool selfHolder = false)
        {
            adopt = null;
            if (fg == IntPtr.Zero) return fg;
            var ps = Pointer;
            uint? tick = Native.LastInputTick();
            long gen;
            IntPtr b = PointerState.BaselineFor(fg, RootOwner(fg), ps.Holder.Read(), ps.Last.Read(), tick,
                (long)Native.GetTickCount64(), selfHolder, out gen);
            if (b == fg || !Native.IsWindow(b)) return fg;
            adopt = new Adoption { Gen = gen, Tick = tick.HasValue ? (long)tick.Value : -1L, Raw = fg };
            return b;
        }

        // A burst holder that died with a button down: lift that button where the cursor is now.
        private static void SendButtonUp(uint upFlag)
        {
            var arr = new[] { new Native.MOUSE_ONLY_INPUT { type = Native.INPUT_MOUSE, mi = new Native.MOUSEINPUT { dwFlags = upFlag } } };
            Native.SendInput(1, arr, Marshal.SizeOf(typeof(Native.MOUSE_ONLY_INPUT)));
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
                // Open the shared pointer blocks and JIT their methods off the command thread, so the first burst
                // does not pay ~1 ms of first-call cost under the lock (swarm plan step 3).
                Task.Run(() =>
                {
                    try
                    {
                        var ps = Pointer;
                        var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic |
                            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static |
                            System.Reflection.BindingFlags.DeclaredOnly;
                        var burstPath = new HashSet<string> { "RunBurst", "RunBurstLocked", "BurstGate", "BurstPreCheck",
                            "SendBurstCore", "BaselineForeground", "HandleRestoreForeground", "RestoreForegroundLocked", "GuardFocus" };
                        foreach (var t in new[] { typeof(PointerState), typeof(SeqBlock), typeof(Program) })
                            foreach (var m in t.GetMethods(flags))
                                if (!m.IsAbstract && !m.ContainsGenericParameters && (t != typeof(Program) || burstPath.Contains(m.Name)))
                                    System.Runtime.CompilerServices.RuntimeHelpers.PrepareMethod(m.MethodHandle);
                    }
                    catch { }
                });
            }
            // cap: cli.--agent (claims an agent label; ping reports it as `agent`)
            if (Array.IndexOf(args, "--agent") >= 0)
            {
                AgentLabel = ClaimAgentLabel(Environment.GetEnvironmentVariable("FASTWINCUA_AGENT"));
            }

            // Swarm plan step 5: stdin is read on its own thread. overlay_point lines go straight to the cursor overlay's
            // latest-point slot (never stuck behind a burst wait); every other line is queued, in order, to this thread.
            AgentCursor.Configure(AgentLabel);
            var queue = new BlockingCollection<string>();
            var reader = new Thread(() => ReadCommands(Console.In, OverlayLine, queue)) { IsBackground = true, Name = "stdin" };
            reader.Start();
            foreach (string line in queue.GetConsumingEnumerable()) RunCommandLine(line);
            AgentCursor.Shutdown();
            return 0;
        }

        // The stdin reader (swarm plan step 5). `overlay` takes an overlay_point line (true = handled, never queued);
        // a cheap substring test keeps every other line off the JSON parser here.
        internal static void ReadCommands(TextReader input, Func<string, bool> overlay, BlockingCollection<string> queue)
        {
            try
            {
                string line;
                while ((line = input.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    if (line.IndexOf("\"overlay_point\"", StringComparison.Ordinal) >= 0 && overlay(line)) continue;
                    queue.Add(line);
                }
            }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
            finally { queue.CompleteAdding(); }
        }

        // cap: overlay_point ({cmd:"overlay_point", params:{x, y}} in physical screen px, no id, no reply; agent workers draw it)
        private static bool OverlayLine(string line)
        {
            bool hasPoint;
            int x, y;
            if (!ParseOverlayPoint(line, out hasPoint, out x, out y)) return false;
            if (hasPoint) AgentCursor.PostPhysical(x, y);
            return true;
        }

        // True when the line is an overlay_point message (even a malformed one, which is dropped: hasPoint false).
        internal static bool ParseOverlayPoint(string line, out bool hasPoint, out int x, out int y)
        {
            hasPoint = false;
            x = y = 0;
            Dictionary<string, object> req;
            try { req = Json.Deserialize<Dictionary<string, object>>(line); } catch { return false; }
            if (req == null || GetStr(req, "cmd", "") != "overlay_point") return false;
            object po;
            var p = req.TryGetValue("params", out po) ? po as Dictionary<string, object> : null;
            if (p == null || !p.ContainsKey("x") || !p.ContainsKey("y")) return true;
            double dx, dy;
            if (!double.TryParse(Convert.ToString(p["x"], CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out dx) ||
                !double.TryParse(Convert.ToString(p["y"], CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out dy) ||
                Math.Abs(dx) > 100000 || Math.Abs(dy) > 100000) return true;
            x = (int)Math.Round(dx);
            y = (int)Math.Round(dy);
            hasPoint = true;
            return true;
        }

        private static void RunCommandLine(string line)
        {
            {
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
                                { "source_hash", BuildInfo.SourceHash }, { "capabilities", BuildInfo.Capabilities },
                                { "agent", AgentLabel }
                            };
                            break;
                        case "scope":
                            result = HandleScope(p);
                            break;
                        case "foreground":
                        {
                            // `hwnd` stays the raw foreground (for "what is in front now" gates); baseline captures use
                            // `baseline_hwnd` (swarm plan step 3: another agent's burst target reads as its baseline).
                            IntPtr fgw = Native.GetForegroundWindow();
                            result = new Dictionary<string, object>
                            {
                                { "ok", true }, { "hwnd", fgw.ToInt64() }, { "pid", (int)Native.ResolvedWindowPid(fgw) }, { "idle_ms", Native.IdleMs() },
                                { "baseline_hwnd", BaselineForeground(fgw).ToInt64() } // cap: foreground.baseline_hwnd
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
                            // cap: get_tree.after_image (win_act's after picture, taken while the tree is read)
                            result = GetBool(p, "after_image", false) ? TreeWithAfterImage(p) : HandleGetTree(p);
                            break;
                        case "after_image":
                            result = FinishAfterImage(StartAfterImage(p));
                            break;
                        case "settle":
                            result = HandleSettle(p);
                            break;
                        case "browser_pid":
                            result = HandleBrowserPid(p);
                            break;
                        case "browser_tabs":
                            result = HandleBrowserTabs(p);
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
                    { "scale", m.Scale }, { "primary", m.Primary }
                });
            }
            return outList;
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
            if (GetBool(p, "include_monitors", true)) res["monitors"] = MonitorList();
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
            var gone = CheckWindowGone(p);
            if (gone != null) return gone;
            if (!Native.IsWindow(hwnd)) return Err("Invalid or closed hwnd");
            // A synchronous SetWindowPos on a hung window would block this worker until it is restarted.
            if (Native.IsHungAppWindow(hwnd)) return NotResponding(hwnd, "set_frame");

            Native.RECT cur;
            if (!Native.GetWindowRect(hwnd, out cur)) return Err("Cannot read window bounds");
            bool anyCoord = HasNum(p, "x") || HasNum(p, "y") || HasNum(p, "width") || HasNum(p, "height");
            // No configured frame exists: the caller gives the rect (win_open/web_open resolve `monitor` to one).
            if (!anyCoord)
                return Err("set_frame needs explicit x, y, width and height (screen px). Monitors and work areas: see win_list `monitors`.");
            // Missing fields keep the window's current value.
            int x = GetInt(p, "x", cur.Left);
            int y = GetInt(p, "y", cur.Top);
            int w = GetInt(p, "width", cur.Right - cur.Left);
            int h = GetInt(p, "height", cur.Bottom - cur.Top);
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
        // Swarm plan step 3: every restore goes through the real-pointer lock (re-entrant inside a burst), waiting at
        // most `lock_wait_ms` (callers set it below their own timeouts); the foreground is read only after the lock.
        private static Dictionary<string, object> HandleRestoreForeground(Dictionary<string, object> p)
        {
            return HandleRestoreForeground(p, Pointer, RestoreForegroundLocked);
        }

        // On a pointer-busy skip, `p` gains since_tick/since_gen/busy_end (the wait's start), which a deferred hand-back
        // re-sends. `tickOf` is the last-input tick source (fakes in --selftest).
        private static Dictionary<string, object> HandleRestoreForeground(Dictionary<string, object> p, PointerState ps,
            Func<IntPtr, Dictionary<string, object>, Dictionary<string, object>> restore, Func<uint?> tickOf = null)
        {
            if (tickOf == null) tickOf = Native.LastInputTick;
            IntPtr prev = new IntPtr(GetLong(p, "hwnd", 0));
            if (prev == IntPtr.Zero || !Native.IsWindow(prev)) return Err("restore_foreground needs a live hwnd");
            int lockWait = Math.Max(0, Math.Min(10000, GetInt(p, "lock_wait_ms", 1200))); // cap: restore_foreground.lock_wait_ms
            var grant = ps.Acquire(lockWait, false, false, 0, 0, SendButtonUp, p.ContainsKey("since_tick") ? null : tickOf);
            if (!grant.Ok)
            {
                if (!p.ContainsKey("since_tick"))
                {
                    p["since_tick"] = grant.WaitTick;
                    p["since_gen"] = grant.WaitGen;
                    p["busy_end"] = grant.BusyEndMs;
                }
                var skip = RestoreSkipped("pointer busy");
                skip["focus_note"] = "restore skipped: pointer busy";
                if (grant.BusyAgent != null) skip["busy_agent"] = grant.BusyAgent;
                return skip;
            }
            try
            {
                var recheck = RecheckRestore(p, ps, tickOf, ref prev);
                if (recheck != null) return recheck;
                var r = restore(prev, p);
                if (prev.ToInt64() != GetLong(p, "hwnd", 0)) r["rebased_to"] = prev.ToInt64();
                // No input was sent (no Alt) and none arrived since the last burst: keep its record's foreground current,
                // so the next burst is not refused as user_active.
                object method;
                if (!grant.Reentrant && Equals(r.ContainsKey("restored") ? r["restored"] : null, true) &&
                    !(r.TryGetValue("method", out method) && Equals(method, "alt_unlock_idle")))
                {
                    long[] last = ps.Last.Read();
                    uint? tick = Native.LastInputTick();
                    long fgNow = Native.GetForegroundWindow().ToInt64();
                    if (last[PointerState.L_VALID] != 0 && tick.HasValue && (uint)last[PointerState.L_TICK] == tick.Value &&
                        last[PointerState.L_FG] != fgNow && fgNow != 0)
                    {
                        last[PointerState.L_FG] = fgNow;
                        ps.Last.Write(last);
                    }
                }
                if (grant.WaitedMs > 0) r["pointer_wait_ms"] = grant.WaitedMs;
                return r;
            }
            finally { ps.Release(grant); }
        }

        // Swarm review fixes, under the lock. A deferred hand-back (since_tick/since_gen) or an adopted baseline
        // (adopt_gen/adopt_tick/adopt_raw) is cancelled when input arrived since then that was not that burst's own.
        // If the adopted holder's burst ended user_intervened, the user chose the window that was in front at
        // adoption: restore to that instead. Two dictionary lookups when neither applies.
        private static Dictionary<string, object> RecheckRestore(Dictionary<string, object> p, PointerState ps, Func<uint?> tickOf,
            ref IntPtr prev)
        {
            bool deferred = p.ContainsKey("since_tick"), adopted = p.ContainsKey("adopt_gen");
            if (!deferred && !adopted) return null;
            long[] last = ps.Last.Read();
            uint? tick = tickOf();
            long adoptGen = GetLong(p, "adopt_gen", 0);
            if ((deferred && PointerState.InputSince(last, tick, GetLong(p, "since_tick", -1), GetLong(p, "since_gen", 0))) ||
                (adopted && PointerState.InputSince(last, tick, GetLong(p, "adopt_tick", -1), adoptGen)))
            {
                var skip = RestoreSkipped("input since the baseline was taken");
                skip["focus_note"] = "restore cancelled: input since the baseline was taken";
                return skip;
            }
            if (adopted && PointerState.UserChose(ps.Holder.Read(), adoptGen))
            {
                IntPtr raw = new IntPtr(GetLong(p, "adopt_raw", 0));
                if (raw == IntPtr.Zero || !Native.IsWindow(raw))
                {
                    var skip = RestoreSkipped("the user chose another window");
                    skip["focus_note"] = "restore cancelled: the user chose another window";
                    return skip;
                }
                prev = raw;
            }
            return null;
        }

        private static Dictionary<string, object> RestoreForegroundLocked(IntPtr prev, Dictionary<string, object> p)
        {
            long expected = GetLong(p, "expected", 0);
            int minIdleMs = Math.Max(0, GetInt(p, "min_idle_ms", 0));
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

        // Swarm plan step 2: facts for the JS scope decision, no UIA. For each hwnd: whether it exists, its resolved
        // (UWP-aware) pid, its root owner (GetAncestor GA_ROOTOWNER: a dialog's owning app window) and that root's
        // resolved pid; plus which of the given agent labels are live (their mutex exists). Sub-ms.
        private static Dictionary<string, object> HandleScope(Dictionary<string, object> p)
        {
            var windows = new List<object>();
            object hv;
            var hwnds = new List<long>();
            if (p.TryGetValue("hwnds", out hv) && hv is System.Collections.IList)
                foreach (object o in (System.Collections.IList)hv) { try { hwnds.Add(Convert.ToInt64(o)); } catch { } }
            foreach (long hwndVal in hwnds)
            {
                IntPtr hwnd = new IntPtr(hwndVal);
                bool exists = hwndVal != 0 && Native.IsWindow(hwnd);
                IntPtr root = exists ? Native.GetAncestor(hwnd, Native.GA_ROOTOWNER) : IntPtr.Zero;
                if (root == IntPtr.Zero) root = hwnd;
                // GA_ROOTOWNER stops at a dialog without WS_POPUP (every Windows Forms one), so also list the owner links,
                // nearest first.
                var owners = new List<object>();
                for (IntPtr o = exists ? Native.GetWindow(hwnd, 4 /* GW_OWNER */) : IntPtr.Zero;
                    o != IntPtr.Zero && owners.Count < 16; o = Native.GetWindow(o, 4))
                    owners.Add(new Dictionary<string, object> { { "hwnd", o.ToInt64() }, { "pid", (long)Native.ResolvedWindowPid(o) } });
                windows.Add(new Dictionary<string, object>
                {
                    { "hwnd", hwndVal }, { "exists", exists },
                    { "pid", exists ? (long)Native.ResolvedWindowPid(hwnd) : 0L },
                    { "owners", owners },
                    { "root", root.ToInt64() },
                    { "root_pid", exists ? (long)Native.ResolvedWindowPid(root) : 0L },
                });
            }
            var live = new List<object>();
            object lv;
            if (p.TryGetValue("labels", out lv) && lv is System.Collections.IList)
                foreach (object o in (System.Collections.IList)lv)
                    if (o is string && AgentLabelLive((string)o)) live.Add(o);
            return new Dictionary<string, object> { { "ok", true }, { "self", AgentLabel }, { "windows", windows }, { "live", live } };
        }

        // Swarm plan step 2: act, set_frame and close_window refuse when the hwnd no longer belongs to the process
        // the caller checked (`expect_pid`, a resolved pid). Pure, so --selftest can drive it with fake lookups.
        // Returns null when the window may be used, else why not.
        private static string WindowGoneReason(IntPtr hwnd, long expectPid, Func<IntPtr, bool> isWindow,
            Func<IntPtr, uint> resolvedPid, Func<IntPtr, bool> unresolvedUwpFrame, Func<uint, bool> pidAlive)
        {
            if (expectPid <= 0) return null;
            if (!isWindow(hwnd)) return "it was closed";
            uint now = resolvedPid(hwnd);
            if (now == (uint)expectPid) return null;
            // A minimized/suspended UWP app's frame resolves to ApplicationFrameHost until its CoreWindow is back:
            // that is not a different window, so it passes while the expected app is still running.
            if (unresolvedUwpFrame(hwnd) && pidAlive((uint)expectPid)) return null;
            return "it now belongs to pid " + now + ", not " + expectPid;
        }

        private static Dictionary<string, object> CheckWindowGone(Dictionary<string, object> p)
        {
            long expect = GetLong(p, "expect_pid", 0);
            if (expect <= 0) return null;
            long hwndVal = GetLong(p, "hwnd", 0);
            string why = WindowGoneReason(new IntPtr(hwndVal), expect, Native.IsWindow, Native.ResolvedWindowPid,
                Native.IsUnresolvedUwpFrame, pid => !string.IsNullOrEmpty(Native.GetExePath(pid)));
            if (why == null) return null;
            var d = ErrCode("window_gone", "window_gone: window " + hwndVal + " is not the window you opened (" + why + "). Nothing was sent.");
            d["next"] = "Re-open it with win_open, or find it again with win_list.";
            return d;
        }

        private static Dictionary<string, object> HandleCloseWindow(Dictionary<string, object> p)
        {
            long hwndVal = GetLong(p, "hwnd", 0);
            if (hwndVal == 0) return Err("close_window requires hwnd");
            IntPtr hwnd = new IntPtr(hwndVal);
            if (!Native.IsWindow(hwnd)) return new Dictionary<string, object> { { "ok", true }, { "already_closed", true } };
            var gone = CheckWindowGone(p);
            if (gone != null) return gone;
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
            // Checked against the caller's hwnd before the token is resolved (a closed window's snapshot is pruned).
            var gone = CheckWindowGone(p);
            if (gone != null) return gone;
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
            // Swarm plan step 5: the overlay marks a token target from the rect cached at tree read (never an el.Current
            // read for it); click/drag/scroll/burst steps post their exact points as they go.
            if (el != null && AgentCursor.Enabled && action != "wait_for")
            {
                try { AgentCursor.PostRect(el.Cached.BoundingRectangle); } catch { }
            }
            Adoption adopt;
            IntPtr fgBeforeAct = BaselineForeground(Native.GetForegroundWindow(), out adopt);
            var result = action == "drag_bg" ? DragWithRoute(hwnd, el, token, p) : HandleActTimed(action, hwnd, el, token, p);
            // A burst's cleanup already decided about focus (refactor plan 2026-12-10 step 2): GuardFocus must not undo
            // a user's own click into the target, and the flags of an ok burst come from the final outcome only.
            BurstFocus bf = null;
            object bfo;
            if (result != null && result.TryGetValue("_burst_focus", out bfo)) { bf = bfo as BurstFocus; result.Remove("_burst_focus"); }
            // Swarm plan step 3: a burst's baseline is read after the pointer lock, so a user click made while it waited
            // is never undone; the late check below uses it (bf.FgBefore for bursts that sent input).
            if (result != null) result.Remove("_published");
            IntPtr guardBase = fgBeforeAct;
            object cbo;
            if (result != null && result.TryGetValue("_burst_baseline", out cbo))
            {
                result.Remove("_burst_baseline");
                if (cbo is IntPtr && (IntPtr)cbo != IntPtr.Zero) { guardBase = (IntPtr)cbo; adopt = null; }
            }
            if (bf != null && bf.FgBefore != IntPtr.Zero) { guardBase = bf.FgBefore; adopt = null; }
            var guard = GuardFocus(result, hwnd, guardBase, bf != null && bf.Policy == "user_intervened", adopt);
            if (bf != null && IsOkResult(result) && bf.FgBefore != IntPtr.Zero)
            {
                bool changed, restored;
                FinalFocusFlags(bf, guard, out changed, out restored);
                result["focus_changed"] = changed;
                result["focus_restored"] = restored;
                if (!changed) result.Remove("focus_note");
            }
            // A WinUI menu (Win11 Notepad's File) closes as soon as focus is handed back, so a lone expand/invoke on
            // it can never be followed up: point at the one-step menu route.
            if ((action == "expand" || action == "invoke") && result.ContainsKey("focus_restored") && IsMenuControl(el))
                result["focus_note"] = "this app's menu closes when focus is handed back; open menu items in one step with {action:'menu', menu_path:['File','Save as']}";
            return result;
        }

        private static bool IsMenuControl(AutomationElement el)
        {
            if (el == null) return false;
            try
            {
                var ct = el.Current.ControlType;
                return ct == ControlType.MenuItem || ct == ControlType.Menu || ct == ControlType.MenuBar;
            }
            catch { return false; }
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
                CarryBurstBaseline(br, bg);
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
            CarryBurstBaseline(b, r);
            return r;
        }

        private static void CarryBurstBaseline(Dictionary<string, object> from, Dictionary<string, object> to)
        {
            object v;
            if (from != null && to != null && from.TryGetValue("_burst_baseline", out v)) to["_burst_baseline"] = v;
        }

        // An app may activate itself when driven through UIA (Win11 Paint's brush-size slider does on set_range).
        // When the foreground moved from the user's window to the target's own process during this step, hand it
        // back with the same guarded restore win_open uses. Costs two GetForegroundWindow calls when nothing moved.
        private sealed class GuardOutcome
        {
            public bool Sampled;    // a foreground sample was taken
            public IntPtr FinalFg;  // GuardFocus's latest existing foreground observation
            public bool TargetFg;   // FinalFg was in the target's process when sampled
            public bool Attempted;  // a restore was called
            public bool AltTapped;  // that restore used the idle Alt unlock (an input event)
        }

        private static GuardOutcome GuardFocus(Dictionary<string, object> result, IntPtr hwnd, IntPtr fgBefore, bool noRestore = false,
            Adoption adopt = null)
        {
            var g = new GuardOutcome();
            if (result == null || fgBefore == IntPtr.Zero) return g;
            IntPtr fgNow = Native.GetForegroundWindow();
            g.Sampled = true;
            g.FinalFg = fgNow;
            if (fgNow == fgBefore || fgNow == IntPtr.Zero) return g;
            uint targetPid = Native.ResolvedWindowPid(hwnd);
            if (targetPid == 0 || Native.ResolvedWindowPid(fgNow) != targetPid) return g;
            g.TargetFg = true;
            if (Native.ResolvedWindowPid(fgBefore) == targetPid) return g;
            if (noRestore) return g; // the user clicked into the target during the burst's re-check: leave it
            g.Attempted = true;
            var rp = new Dictionary<string, object> { { "hwnd", fgBefore.ToInt64() }, { "expected", fgNow.ToInt64() } };
            if (adopt != null) { rp["adopt_gen"] = adopt.Gen; rp["adopt_tick"] = adopt.Tick; rp["adopt_raw"] = adopt.Raw.ToInt64(); }
            var rr = HandleRestoreForeground(rp);
            bool rrOk = rr != null && Equals(rr.ContainsKey("restored") ? rr["restored"] : null, true);
            g.AltTapped = rr != null && rr.ContainsKey("method") && Equals(rr["method"], "alt_unlock_idle");
            if (rrOk) g.FinalFg = Native.GetForegroundWindow(); // the existing conditional read
            IntPtr want = rr != null && rr.ContainsKey("rebased_to") ? new IntPtr(Convert.ToInt64(rr["rebased_to"])) : fgBefore;
            bool restored = rrOk && g.FinalFg == want;
            if (restored) { result["focus_restored"] = true; result["focus_stolen_briefly"] = true; }
            else
            {
                result["focus_changed"] = true;
                result["focus_note"] = rr != null && rr.ContainsKey("focus_note") ? rr["focus_note"] :
                    "the app took the foreground during this step and it could not be handed back";
                // Swarm review fix: one deferred hand-back once the pointer is free; the reply does not wait for it.
                if (rr != null && rp.ContainsKey("since_tick"))
                {
                    ScheduleDeferredHandBack(rp, Pointer, RestoreForegroundLocked, null, LogDeferredHandBack);
                    result["focus_note"] = "restore deferred until pointer free";
                }
            }
            return g;
        }

        // Swarm review fix: a GuardFocus restore skipped as "pointer busy" runs once more on a background thread as soon
        // as the lock is free, waiting at most until the busy holder's published end + 500 ms (300 ms..5 s). Same
        // `expected` gate, and RecheckRestore cancels it if input arrived since the first wait began that was not the
        // busy burst's own. The outcome is logged to stderr (the act already replied).
        private const int DeferredMarginMs = 500, DeferredMinWaitMs = 300, DeferredMaxWaitMs = 5000;

        private static Thread ScheduleDeferredHandBack(Dictionary<string, object> rp, PointerState ps,
            Func<IntPtr, Dictionary<string, object>, Dictionary<string, object>> restore, Func<uint?> tickOf,
            Action<Dictionary<string, object>> done)
        {
            var dp = new Dictionary<string, object>(rp);
            long end = GetLong(rp, "busy_end", 0);
            long remaining = end > 0 ? end - (long)Native.GetTickCount64() : 0;
            dp["lock_wait_ms"] = (int)Math.Max(DeferredMinWaitMs, Math.Min(DeferredMaxWaitMs, remaining + DeferredMarginMs));
            var t = new Thread(() =>
            {
                Dictionary<string, object> r;
                try { r = HandleRestoreForeground(dp, ps, restore, tickOf); }
                catch (Exception ex) { r = Err(ex.Message); }
                if (done != null) { try { done(r); } catch { } }
            }) { IsBackground = true, Name = "deferred-handback" };
            t.Start();
            return t;
        }

        private static void LogDeferredHandBack(Dictionary<string, object> r)
        {
            object v;
            string what = r != null && r.TryGetValue("restored", out v) && Equals(v, true) ? "restored" :
                "not restored (" + Convert.ToString(r != null && r.TryGetValue("reason", out v) ? v : r != null && r.TryGetValue("error", out v) ? v : "unknown") + ")";
            try { Console.Error.WriteLine("fastwincua: deferred hand-back " + what); } catch { }
        }

        // The burst cleanup's focus decision, carried to HandleAct (never serialized: HandleAct removes it).
        private sealed class BurstFocus
        {
            public readonly string Policy;      // left_for_menu | user_intervened | other_window | none
            public readonly bool Attempted;     // the cleanup actually called a restore
            public readonly IntPtr FgBefore;    // the burst's own baseline (its fgBefore)
            public readonly IntPtr Settled;     // the cleanup's settle sample
            public BurstFocus(string policy, bool attempted, IntPtr fgBefore, IntPtr settled)
            { Policy = policy; Attempted = attempted; FgBefore = fgBefore; Settled = settled; }
        }

        // Precedence: right-click menu, then user activity, then another process took focus.
        private static string BurstFocusPolicy(bool leftForMenu, bool userIntervened, bool otherWindow)
        {
            if (leftForMenu) return "left_for_menu";
            if (userIntervened) return "user_intervened";
            if (otherWindow) return "other_window";
            return "none";
        }

        // Final flags of an ok burst step. GuardFocus's sample counts only when it acted on or saw the target
        // (else a user switching to an unrelated window during effect verification would read as focus taken).
        private static void FinalFocusFlags(BurstFocus bf, GuardOutcome g, out bool changed, out bool restored)
        {
            IntPtr final = g.Sampled && (g.Attempted || g.TargetFg) ? g.FinalFg : bf.Settled;
            restored = (bf.Attempted || g.Attempted) && final == bf.FgBefore;
            changed = final != bf.FgBefore && bf.Policy != "user_intervened";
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
            // A burst that waited for the pointer re-takes this probe under the lock (swarm plan step 3).
            var ctx = new ActCtx { Hwnd = hwnd, Verify = verify, Probe = before };
            var outerCtx = _actCtx;
            _actCtx = ctx;
            Dictionary<string, object> result;
            try { result = HandleActCore(action, hwnd, el, token, p); }
            finally { _actCtx = outerCtx; }
            before = ctx.Probe;
            double actMs = actSw.Elapsed.TotalMilliseconds;
            double effectExact = 0;
            if (verify && result != null && Equals(result.ContainsKey("ok") ? result["ok"] : null, true))
            {
                if (result.ContainsKey("pending")) result["effect"] = "unknown";
                else if (ctx.ProbeMissed) { result["effect"] = "unknown"; result["effect_evidence"] = "probe_refresh_timeout"; }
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

            Dictionary<string, object> r;
            if (el != null || action == "scroll_bg")
            {
                r = RunUia(action, token, sw => HandleLiveAction(action, hwnd, el, token, p, sw));
                // Swarm plan step 3: the UIA thread only reads a burst's point; if that read timed out, nothing is sent
                // (the late burst request is dropped with the UIA thread's result).
                if (r != null && r.ContainsKey("pending") && GetBool(p, "burst", false) &&
                    (action == "click_bg" || action == "double_click_bg" || action == "right_click_bg"))
                    return ErrCode("uia_timeout", action + " burst refused: reading the target point timed out after " +
                        ActionTimeoutMs + "ms. Nothing was sent; re-read the tree before retrying.");
            }
            else r = HandleLiveAction(action, hwnd, el, token, p, Stopwatch.StartNew());
            // Bursts run here, on the command thread, outside RunUia: the pointer lock is taken and released on one
            // thread and a RunUia timeout can never leave a burst waiting or running.
            object job;
            if (r != null && r.TryGetValue("_burst_req", out job))
            {
                var bj = (BurstJob)job;
                var res = RunBurst(RealBurstEnv(), bj);
                if (bj.Token.Length > 0 && IsOkResult(res)) res["token"] = bj.Token;
                return res;
            }
            return r;
        }

        // Per-act state a burst may refresh under the lock (command thread only).
        private sealed class ActCtx
        {
            public IntPtr Hwnd;
            public bool Verify, ProbeMissed;
            public EffectProbe Probe;
        }
        [ThreadStatic] private static ActCtx _actCtx;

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

        private const int ProbeUiaMs = 400;
        private static readonly Stopwatch SlowClock = Stopwatch.StartNew();
        private static readonly SlowReads SlowUia = new SlowReads(30000);

        // Windows (hwnd + title, so a new page or document is measured afresh) whose UIA read timed out lately.
        private sealed class SlowReads
        {
            private readonly long _ttlMs;
            private readonly Dictionary<string, long> _until = new Dictionary<string, long>();
            public SlowReads(long ttlMs) { _ttlMs = ttlMs; }
            public void Mark(string key, long now)
            {
                if (_until.Count >= 64) _until.Clear();
                _until[key] = now + _ttlMs;
            }
            public bool IsSlow(string key, long now)
            {
                long until;
                if (!_until.TryGetValue(key, out until)) return false;
                if (now < until) return true;
                _until.Remove(key);
                return false;
            }
        }

        private static EffectProbe TakeProbe(IntPtr hwnd)
        {
            var probe = new EffectProbe();
            var pixTask = Task.Run(() => CapturePixels(hwnd));
            // A window too big to read in time would cost the full 400 ms before every step and still give nothing to
            // compare: remember it for a while and go by windows + pixels, which is what a timed-out read left anyway.
            string slowKey = hwnd.ToInt64() + "|" + TitleOf(hwnd);
            if (!SlowUia.IsSlow(slowKey, SlowClock.ElapsedMilliseconds))
            {
                var uiaSw = Stopwatch.StartNew();
                probe.Uia = UiaSignature(hwnd, ProbeUiaMs);
                if (probe.Uia == null && uiaSw.ElapsedMilliseconds >= ProbeUiaMs) SlowUia.Mark(slowKey, SlowClock.ElapsedMilliseconds);
            }
            probe.Windows = WindowsSignature(hwnd);
            probe.Pix = WaitCapture(pixTask, 700);
            return probe;
        }

        // The effect probe re-taken under the pointer lock after a wait, capped (swarm plan step 3). Null = missed the
        // cap or lost a component the first probe had: the step's effect is then "unknown".
        private static EffectProbe TakeProbeCapped(IntPtr hwnd, EffectProbe first, int capMs)
        {
            var sw = Stopwatch.StartNew();
            var pixTask = first != null && first.Pix == null ? null : Task.Run(() => CapturePixels(hwnd));
            var probe = new EffectProbe();
            probe.Uia = first != null && first.Uia == null ? null : UiaSignature(hwnd, Math.Max(20, capMs - 30), capMs);
            probe.Windows = WindowsSignature(hwnd);
            probe.Pix = pixTask == null ? null : WaitCapture(pixTask, Math.Max(0, capMs - (int)sw.ElapsedMilliseconds));
            if (sw.ElapsedMilliseconds > capMs + 10) return null;
            if (first != null && ((first.Uia != null && probe.Uia == null) || (first.Pix != null && probe.Pix == null))) return null;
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

            // Burst focus (refactor plan 2026-12-10 step 2): decision precedence and the final flags.
            add("policy: right-click wins", true, BurstFocusPolicy(true, true, true) == "left_for_menu");
            add("policy: user activity after a first attempt", true, BurstFocusPolicy(false, true, false) == "user_intervened");
            add("policy: other process", true, BurstFocusPolicy(false, false, true) == "other_window");
            add("policy: none", true, BurstFocusPolicy(false, false, false) == "none");
            IntPtr U = new IntPtr(100), T = new IntPtr(200), O = new IntPtr(300);
            Func<BurstFocus, GuardOutcome, string> flags = (b, g) =>
            {
                bool ch, rs;
                FinalFocusFlags(b, g, out ch, out rs);
                return (ch ? "C" : "-") + (rs ? "R" : "-");
            };
            add("flags: burst handed back, late restore failed", true,
                flags(new BurstFocus("none", true, U, U), new GuardOutcome { Sampled = true, FinalFg = T, TargetFg = true, Attempted = true }) == "C-");
            add("flags: burst handed back, no late activation", true,
                flags(new BurstFocus("none", true, U, U), new GuardOutcome { Sampled = true, FinalFg = U }) == "-R");
            add("flags: GuardFocus restore succeeded", true,
                flags(new BurstFocus("none", false, U, U), new GuardOutcome { Sampled = true, FinalFg = U, TargetFg = true, Attempted = true }) == "-R");
            add("flags: nothing attempted, user's window in front", true,
                flags(new BurstFocus("none", false, U, U), new GuardOutcome { Sampled = true, FinalFg = U }) == "--");
            add("flags: user intervened", true,
                flags(new BurstFocus("user_intervened", true, U, T), new GuardOutcome { Sampled = true, FinalFg = T, TargetFg = true }) == "--");
            add("flags: user switched window before the burst (burst baseline)", true,
                flags(new BurstFocus("none", false, O, O), new GuardOutcome { Sampled = true, FinalFg = O }) == "--");
            add("flags: user switched to an unrelated window during verification", true,
                flags(new BurstFocus("none", true, U, U), new GuardOutcome { Sampled = true, FinalFg = O }) == "-R");
            add("flags: GuardFocus never sampled, settle sample used", true,
                flags(new BurstFocus("left_for_menu", false, U, T), new GuardOutcome()) == "C-");

            // Scope (swarm plan step 2): window_gone on a resolved-pid mismatch; a UWP-hosted hwnd passes.
            // Frame T is hosted by ApplicationFrameHost (raw pid 10); its CoreWindow belongs to the app (pid 20).
            Func<IntPtr, bool> alive = h => true;
            Func<IntPtr, bool> notUwp = h => false;
            Func<uint, bool> running = pid => true;
            Func<IntPtr, uint> uwpResolved = h => Native.ResolvePid(10, 20);
            add("window_gone: resolved pid changed", true,
                WindowGoneReason(T, 77, alive, h => 999, notUwp, running) != null);
            add("window_gone: window closed", true,
                WindowGoneReason(T, 77, h => false, h => 77, notUwp, running) != null);
            add("window_gone: same resolved pid passes", true,
                WindowGoneReason(T, 77, alive, h => 77, notUwp, running) == null);
            add("window_gone: no expect_pid, no check", true,
                WindowGoneReason(T, 0, h => false, h => 0, notUwp, running) == null);
            add("UWP-hosted hwnd passes with the app pid", true,
                WindowGoneReason(T, 20, alive, uwpResolved, notUwp, running) == null);
            add("UWP-hosted hwnd: ApplicationFrameHost pid is not the app", true,
                WindowGoneReason(T, 10, alive, uwpResolved, notUwp, running) != null);
            add("UWP frame minimized (unresolved) passes while the app runs", true,
                WindowGoneReason(T, 20, alive, h => Native.ResolvePid(10, 0), h => true, running) == null);
            add("UWP frame unresolved and the app is gone", true,
                WindowGoneReason(T, 20, alive, h => Native.ResolvePid(10, 0), h => true, pid => false) != null);

            // delay_ms: ends after a quiet spell; any movement, however small, starts the spell again.
            Func<PixelFrame, List<PixelFrame>> one = f => new List<PixelFrame> { f };
            var qt = new QuietTracker(150);
            add("settle: first look is never quiet", false, qt.Feed("w", one(blank()), null, 0));
            add("settle: not quiet before the spell is over", false, qt.Feed("w", one(blank()), null, 100));
            add("settle: quiet after the spell", true, qt.Feed("w", one(blank()), null, 150));
            add("settle: a small spinner restarts it", false, qt.Feed("w", one(spinA), null, 160));
            add("settle: and counts from there", false, qt.Feed("w", one(spinA), null, 300));
            add("settle: a new popup restarts it", false, qt.Feed("w|popup", new List<PixelFrame> { spinA, blank() }, null, 320));
            add("settle: quiet with the popup open", true, qt.Feed("w|popup", new List<PixelFrame> { spinA, blank() }, null, 470));
            add("settle: a blinking caret is ignored", true, qt.Feed("w|popup", new List<PixelFrame> { paint(spinA, 5, 5, 1, 3, 20), blank() }, caretRect, 480));
            add("settle: longer pauses need a longer quiet spell", true, SettleQuietMs(300) == 150 && SettleQuietMs(900) == 300 && SettleQuietMs(2000) == 500);
            // Slow UIA reads are remembered per window + title, then tried again.
            var slow = new SlowReads(1000);
            slow.Mark("1|a", 0);
            add("slow read: skipped while remembered", true, slow.IsSlow("1|a", 999));
            add("slow read: another title is measured", false, slow.IsSlow("1|b", 10));
            add("slow read: tried again later", false, slow.IsSlow("1|a", 1000));

            PointerSelfTest(add);
            double lockUs = PointerOverheadUs();
            cases.Add(new Dictionary<string, object>
            {
                { "name", "pointer: uncontended lock path costs < 100 us (warm)" }, { "expect", true }, { "got", lockUs < 100 },
                { "pass", lockUs < 100 }, { "us", Math.Round(lockUs, 2) }
            });

            OverlaySelfTest(add);

            // DWM frame bounds are physical; a system-aware worker sees a 100% monitor scaled by 1.25 (live-swarm).
            Func<int, int, int, int, Native.RECT> rc = (l, t, r, b) => new Native.RECT { Left = l, Top = t, Right = r, Bottom = b };
            var mapped = Native.MapPhysicalRect(rc(-1053, 600, -227, 1193), rc(-1060, 600, -220, 1200), rc(-1280, 750, -230, 1500));
            add("visible rect: physical DWM bounds mapped into the worker's scaled space", true,
                mapped.Left == -1271 && mapped.Top == 750 && mapped.Right == -239 && mapped.Bottom == 1491);
            var same = Native.MapPhysicalRect(rc(7, 0, 93, 93), rc(0, 0, 100, 100), rc(0, 0, 100, 100));
            add("visible rect: unchanged when the window rect is not scaled", true, same.Left == 7 && same.Right == 93 && same.Bottom == 93);
            using (var printed = new Bitmap(100, 80, PixelFormat.Format32bppRgb))
            {
                using (var g = Graphics.FromImage(printed)) g.FillRectangle(Brushes.White, 0, 0, 80, 64);
                add("screenshot: PrintWindow drew only the physical 80x64 part of a 100x80 frame", true, UntouchedBeyond(printed, 80, 64));
                printed.SetPixel(90, 10, Color.Red);
                add("screenshot: content beyond the physical size means it drew the whole frame", false, UntouchedBeyond(printed, 80, 64));
            }

            bool ok = cases.TrueForAll(c => (bool)c["pass"]);
            Console.WriteLine(Json.Serialize(new Dictionary<string, object> { { "ok", ok }, { "cases", cases } }));
            return ok ? 0 : 1;
        }

        // ---- Swarm plan step 5 selftest: the stdin reader routes overlay points past a slow command; overlay window ----
        private static void OverlaySelfTest(Action<string, bool, bool> add)
        {
            string input = "{\"id\":1,\"cmd\":\"slow\"}\n" +
                "{\"cmd\":\"overlay_point\",\"params\":{\"x\":-500,\"y\":321.4}}\n" +
                "{\"id\":2,\"cmd\":\"type\",\"params\":{\"text\":\"overlay_point\"}}\n" +
                "{\"cmd\":\"overlay_point\",\"params\":{\"x\":\"bad\"}}\n" +
                "{\"id\":3,\"cmd\":\"fast\"}\n";
            var queue = new BlockingCollection<string>();
            var sw = Stopwatch.StartNew();
            var order = new List<string>();
            long slowDoneMs = -1;
            var consumer = new Thread(() =>
            {
                foreach (string l in queue.GetConsumingEnumerable())
                {
                    order.Add(GetStr(Json.Deserialize<Dictionary<string, object>>(l), "cmd", ""));
                    if (order.Count == 1) { Thread.Sleep(300); slowDoneMs = sw.ElapsedMilliseconds; }
                }
            });
            consumer.Start();
            var points = new List<string>();
            long pointMs = -1;
            Func<string, bool> overlay = l =>
            {
                bool has;
                int x, y;
                if (!ParseOverlayPoint(l, out has, out x, out y)) return false;
                if (has) { lock (points) points.Add(x + "," + y); if (pointMs < 0) pointMs = sw.ElapsedMilliseconds; }
                return true;
            };
            ReadCommands(new StringReader(input), overlay, queue);
            bool drained = consumer.Join(3000);
            // Ordering, not a wall-clock bound: slow CI runners (JIT, cold start) can take >150 ms to read the first line.
            add("overlay: reader posts the point while a slow command runs", true, pointMs >= 0 && slowDoneMs >= 250 && pointMs < slowDoneMs);
            add("overlay: commands keep their order; overlay lines are not queued", true,
                drained && string.Join(",", order) == "slow,type,fast");
            add("overlay: point parsed, malformed overlay line dropped", true, string.Join(";", points) == "-500,321");

            // The real window: untitled, our class, click-through, never shown before a point, and the burst gate's
            // overlay test matches it by class.
            AgentCursor.ConfigureFor("A1", true);
            AgentCursor.EnsureStarted();
            IntPtr h = AgentCursor.WaitWindow(3000);
            var cls = new StringBuilder(64);
            if (h != IntPtr.Zero) Native.GetClassName(h, cls, cls.Capacity);
            add("overlay: window created with class " + AgentCursor.ClassName + (AgentCursor.OffReason != null ? " (" + AgentCursor.OffReason + ")" : ""),
                true, h != IntPtr.Zero && cls.ToString() == AgentCursor.ClassName);
            add("overlay: untitled and hidden until a point arrives", true,
                h != IntPtr.Zero && Native.GetWindowTextLength(h) == 0 && !Native.IsWindowVisible(h));
            add("overlay: IsKnownTransparentOverlay matches the class", true, h != IntPtr.Zero && IsKnownTransparentOverlay(h));
            add("overlay: a desktop window is not an overlay", false, IsKnownTransparentOverlay(Native.GetDesktopWindow()));
            AgentCursor.Shutdown();
            AgentCursor.ConfigureFor(null, false);
            add("overlay: a worker without a label draws nothing", false, AgentCursor.Enabled);
        }

        // ---- Swarm plan step 3 selftest: pointer lock, LastBurst and baseline rules on private names and a fake desk ----

        private sealed class FakeDesk
        {
            public IntPtr Fg, Target, FgAfterCore;
            public uint? Tick = 1000;
            public uint OurTick = 2000;     // the tick our fake SendInput leaves
            public uint IdleMs = 5000;
            public Native.POINT Cursor = new Native.POINT { X = 50, Y = 60 };
            public string Gone, Policy = "none";
            public Native.RECT? Rect = new Native.RECT { Left = 0, Top = 0, Right = 800, Bottom = 600 };
            public bool RefreshOk = true, GuardRestores = true, InputDuringHandback;
            public int ProbeRefreshes, CoreRuns;
            public IntPtr GateBaseline;
            public readonly List<uint> ButtonUps = new List<uint>();
            public readonly Dictionary<IntPtr, IntPtr> Roots = new Dictionary<IntPtr, IntPtr>();
        }

        private static BurstEnv FakeBurstEnv(PointerState ps, FakeDesk d)
        {
            Func<IntPtr, IntPtr> rootOf = h => d.Roots.ContainsKey(h) ? d.Roots[h] : h;
            return new BurstEnv
            {
                Ptr = ps,
                Fg = () => d.Fg,
                Baseline = (fg, self) => PointerState.BaselineFor(fg, rootOf(fg), ps.Holder.Read(), ps.Last.Read(), d.Tick,
                    (long)Native.GetTickCount64(), self),
                RootOf = rootOf,
                Tick = () => d.Tick,
                AnyHeld = () => false,
                WindowGone = job => d.Gone,
                WindowRect = h => d.Rect,
                RefreshPoint = (job, cap) => d.RefreshOk,
                RefreshProbe = cap => d.ProbeRefreshes++,
                Gate = (job, baseline, snap) =>
                {
                    d.GateBaseline = baseline;
                    if (d.IdleMs < 200 && !PointerState.OnlyOurLastBurst(snap, d.Tick, true, d.Cursor, baseline))
                        return ErrCode("user_active", "fake: user input active");
                    return null;
                },
                Core = (job, bl, begin, button, settle) =>
                {
                    d.CoreRuns++;
                    begin();
                    button(job.Up);
                    button(0);
                    d.Tick = d.OurTick;
                    d.IdleMs = 30;
                    if (d.FgAfterCore != IntPtr.Zero) d.Fg = d.FgAfterCore;
                    settle.Tick = d.Tick;
                    settle.CursorOk = true;
                    settle.Cur = d.Cursor;
                    settle.Fg = d.Fg;
                    var r = new Dictionary<string, object> { { "ok", true } };
                    r["_burst_focus"] = new BurstFocus(d.Policy, false, bl, d.Fg);
                    return r;
                },
                Guard = (res, h, bl, noRestore) =>
                {
                    var g = new GuardOutcome { Sampled = true, FinalFg = d.Fg };
                    if (d.Fg != bl && d.Fg == d.Target && !noRestore && d.GuardRestores && d.Policy == "none")
                    {
                        g.Attempted = true;
                        g.TargetFg = true;
                        d.Fg = bl;
                        g.FinalFg = bl;
                    }
                    if (d.InputDuringHandback) d.Tick = d.Tick + 1;
                    return g;
                },
                ButtonUp = f => d.ButtonUps.Add(f),
                Sleep = ms => { }
            };
        }

        private static BurstJob FakeJob(IntPtr target, int waitMs = 4000)
        {
            return new BurstJob
            {
                Hwnd = target, Action = "click_bg", Pts = new List<Native.POINT> { new Native.POINT { X = 10, Y = 10 } },
                Steps = 1, Clicks = 1, Down = Native.MOUSEEVENTF_LEFTDOWN, Up = Native.MOUSEEVENTF_LEFTUP, PointerWaitMs = waitMs,
                EstimateMs = 100, HaveRect = true, Rect = new Native.RECT { Left = 0, Top = 0, Right = 800, Bottom = 600 }
            };
        }

        private static int _selfTestSeq;
        private static string SelfTestPrefix()
        {
            return @"Local\FastWinCUA.SelfTest" + Process.GetCurrentProcess().Id + "." + (++_selfTestSeq) + ".";
        }

        // Another "agent" holding the pointer on its own thread for holdMs (expected end endMs). abandon: exit holding it.
        private static Thread HoldPointer(string prefix, int holdMs, long endMs, uint buttonUp, bool abandon, ManualResetEvent held)
        {
            var t = new Thread(() =>
            {
                var other = new PointerState(prefix);
                var g = other.Acquire(0, true, false, 7, endMs, null);
                if (buttonUp != 0) other.SetButton(buttonUp);
                held.Set();
                Thread.Sleep(holdMs);
                if (!abandon) other.Release(g);
            });
            t.IsBackground = true;
            t.Start();
            held.WaitOne(2000);
            return t;
        }

        private static string Code(Dictionary<string, object> r)
        {
            object c;
            return r != null && r.TryGetValue("code", out c) ? Convert.ToString(c) : IsOkResult(r) ? "ok" : "error";
        }

        // Average extra work an uncontended burst does for the pointer lock, warm: two baseline reads (HandleAct and
        // post-lock), acquire, final pid/rect check, LastBurst snapshot, holder writes, publish, release.
        private static double PointerOverheadUs()
        {
            var ps = new PointerState(SelfTestPrefix());
            IntPtr live = Native.GetDesktopWindow();
            long pid = Native.ResolvedWindowPid(live);
            Action once = () =>
            {
                IntPtr fg = Native.GetForegroundWindow();
                PointerState.BaselineFor(fg, RootOwner(fg), ps.Holder.Read(), ps.Last.Read(), Native.LastInputTick(), (long)Native.GetTickCount64(), false);
                var g = ps.Acquire(4000, true, true, 1, 900, null);
                WindowGoneReason(live, pid, Native.IsWindow, Native.ResolvedWindowPid, Native.IsUnresolvedUwpFrame, p => true);
                Native.RECT r;
                Native.GetWindowRect(live, out r);
                fg = Native.GetForegroundWindow();
                PointerState.BaselineFor(fg, RootOwner(fg), ps.Holder.Read(), ps.Last.Read(), Native.LastInputTick(), (long)Native.GetTickCount64(), true);
                ps.Last.Read();
                ps.BeginInput(RootOwner(live), fg);
                ps.SetButton(Native.MOUSEEVENTF_LEFTUP);
                ps.SetButton(0);
                ps.PublishLast(1, new Native.POINT(), fg);
                ps.Release(g);
            };
            for (int i = 0; i < 50; i++) once(); // warm (JIT)
            const int n = 500;
            var sw = Stopwatch.StartNew();
            for (int i = 0; i < n; i++) once();
            return sw.Elapsed.TotalMilliseconds * 1000.0 / n;
        }

        private static void PointerSelfTest(Action<string, bool, bool> add)
        {
            IntPtr U = new IntPtr(0x1100), T = new IntPtr(0x2200), T2 = new IntPtr(0x2300), M = new IntPtr(0x2400), V = new IntPtr(0x3300);
            add("pointer: a worker started without --agent claims no label", true, AgentLabel == null);

            // LastBurst: consecutive bursts discount only their own input.
            {
                var ps = new PointerState(SelfTestPrefix());
                var d = new FakeDesk { Fg = U, Target = T, FgAfterCore = T };
                var env = FakeBurstEnv(ps, d);
                var r1 = RunBurst(env, FakeJob(T));
                add("lastburst: first burst ok and published", true, Code(r1) == "ok" && Equals(r1["_published"], true));
                var r2 = RunBurst(env, FakeJob(T));
                add("lastburst: second burst with matching tick/cursor/fg is not user_active", true, Code(r2) == "ok");
                d.Tick = d.OurTick + 1; d.IdleMs = 10; // the user typed
                var r3 = RunBurst(env, FakeJob(T));
                add("lastburst: a newer tick is refused user_active", true, Code(r3) == "user_active");
            }
            {
                var ps = new PointerState(SelfTestPrefix());
                var d = new FakeDesk { Fg = U, Target = T, FgAfterCore = T, InputDuringHandback = true };
                var r = RunBurst(FakeBurstEnv(ps, d), FakeJob(T));
                add("lastburst: nothing published when input arrived during hand-back", true,
                    Code(r) == "ok" && Equals(r["_published"], false) && ps.Last.Read()[PointerState.L_VALID] == 0);
            }

            // Rebuilt BurstFocus: the locked GuardFocus's hand-back counts.
            {
                var ps = new PointerState(SelfTestPrefix());
                var d = new FakeDesk { Fg = U, Target = T, FgAfterCore = T };
                var r = RunBurst(FakeBurstEnv(ps, d), FakeJob(T));
                var bf = r["_burst_focus"] as BurstFocus;
                bool ch = true, rs = false;
                if (bf != null) FinalFocusFlags(bf, new GuardOutcome { Sampled = true, FinalFg = U }, out ch, out rs);
                add("rebuilt BurstFocus gives focus_restored after a locked hand-back", true, bf != null && rs && !ch);
            }

            // pointer_busy past the budget, then a burst right after release.
            {
                string pre = SelfTestPrefix();
                var held = new ManualResetEvent(false);
                var t = HoldPointer(pre, 400, 60000, 0, false, held);
                var d = new FakeDesk { Fg = U, Target = T };
                var sw = Stopwatch.StartNew();
                var r = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T, 300));
                add("pointer_busy at once when the holder's end is past the budget", true,
                    Code(r) == "pointer_busy" && Equals(r["busy_agent"], "A7") && sw.ElapsedMilliseconds < 200 && d.CoreRuns == 0);
                t.Join();
                var r2 = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T, 300));
                add("pointer: a burst succeeds right after release", true, Code(r2) == "ok" && !r2.ContainsKey("pointer_wait_ms"));
            }
            {
                string pre = SelfTestPrefix();
                var held = new ManualResetEvent(false);
                var t = HoldPointer(pre, 120, 100, 0, false, held);
                var d = new FakeDesk { Fg = U, Target = T };
                var r = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T, 2000));
                t.Join();
                add("pointer: waits within the budget, then refreshes the probe and sends", true,
                    Code(r) == "ok" && r.ContainsKey("pointer_wait_ms") && d.ProbeRefreshes == 1);
            }

            // Abandoned lock with button_down: one button-up first.
            {
                string pre = SelfTestPrefix();
                var held = new ManualResetEvent(false);
                var t = HoldPointer(pre, 0, 100, Native.MOUSEEVENTF_LEFTUP, true, held);
                t.Join();
                var d = new FakeDesk { Fg = U, Target = T };
                var r = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T));
                add("abandoned lock with button_down sends one button-up", true,
                    Code(r) == "ok" && d.ButtonUps.Count == 1 && d.ButtonUps[0] == Native.MOUSEEVENTF_LEFTUP && Equals(r["pointer_abandoned"], true));
            }

            // window_gone and moved after the wait; the refusal carries the post-lock baseline.
            {
                string pre = SelfTestPrefix();
                var held = new ManualResetEvent(false);
                var t = HoldPointer(pre, 80, 100, 0, false, held);
                var d = new FakeDesk { Fg = V, Target = T, Gone = "it now belongs to pid 9" }; // the user clicked V while we waited
                var r = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T));
                t.Join();
                add("window_gone after the lock wait, nothing sent", true, Code(r) == "window_gone" && d.CoreRuns == 0);
                add("a refusal after a wait carries the post-lock baseline", true,
                    r.ContainsKey("_burst_baseline") && (IntPtr)r["_burst_baseline"] == V);
            }
            {
                string pre = SelfTestPrefix();
                var held = new ManualResetEvent(false);
                var t = HoldPointer(pre, 80, 100, 0, false, held);
                var d = new FakeDesk { Fg = U, Target = T, Rect = new Native.RECT { Left = 40, Top = 0, Right = 840, Bottom = 600 } };
                var r = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T));
                t.Join();
                add("moved when the rect changed during the wait", true, Code(r) == "moved" && d.CoreRuns == 0);
            }

            // Restores go through the lock.
            {
                string pre = SelfTestPrefix();
                IntPtr live = Native.GetDesktopWindow();
                var held = new ManualResetEvent(false);
                var t = HoldPointer(pre, 120, 100, 0, false, held);
                var rr = HandleRestoreForeground(new Dictionary<string, object> { { "hwnd", live.ToInt64() }, { "expected", 0x7ffff0L } },
                    new PointerState(pre), RestoreForegroundLocked);
                t.Join();
                add("restore waits for the pointer, then skips when the foreground is no longer `expected`", true,
                    rr.ContainsKey("pointer_wait_ms") && Equals(rr["restored"], false) &&
                    Convert.ToString(rr.ContainsKey("reason") ? rr["reason"] : "").Contains("no longer"));
                held = new ManualResetEvent(false);
                t = HoldPointer(pre, 600, 100, 0, false, held);
                var rb = HandleRestoreForeground(new Dictionary<string, object> { { "hwnd", live.ToInt64() }, { "expected", 0x7ffff0L }, { "lock_wait_ms", 50 } },
                    new PointerState(pre), RestoreForegroundLocked);
                t.Join();
                add("restore skips with a note when lock_wait_ms runs out", true,
                    Equals(rb["restored"], false) && Equals(rb.ContainsKey("focus_note") ? rb["focus_note"] : null, "restore skipped: pointer busy"));
            }

            // BaselineForeground ordering.
            {
                string pre = SelfTestPrefix();
                var a = new PointerState(pre);
                var b = new PointerState(pre);
                long now = (long)Native.GetTickCount64();
                Func<IntPtr, IntPtr, uint?, IntPtr> baseOf = (fg, root, tick) =>
                    PointerState.BaselineFor(fg, root, b.Holder.Read(), b.Last.Read(), tick, (long)Native.GetTickCount64(), false);
                // A's burst target holds focus mid-burst: B's baseline is A's baseline, never A's window.
                var ga = a.Acquire(0, true, false, 1, 5000, null);
                a.BeginInput(T, U);
                add("baseline: A's target in front mid-burst reads as A's baseline", true, baseOf(T, T, 1000) == U);
                add("baseline: a same-process window that is not A's target root is not adopted", true, baseOf(T2, T2, 1000) == T2);
                add("baseline: a dialog owned by A's target (same root) is adopted", true, baseOf(M, T, 1000) == U);
                a.PublishLast(2000, new Native.POINT { X = 1, Y = 1 }, U);
                a.Release(ga);
                add("baseline: after release, A's late-activating target is adopted while no input happened", true, baseOf(T, T, 2000) == U);
                add("baseline: after release, user input into A's target means no adoption", true, baseOf(T, T, 2001) == T);
                add("baseline: the holder never adopts from itself (selfHolder)", true,
                    PointerState.BaselineFor(T, T, b.Holder.Read(), b.Last.Read(), 1000, now, true) == T);
            }
            {
                // A right-click burst (left_for_menu) is not adopted and publishes no record.
                string pre = SelfTestPrefix();
                var a = new PointerState(pre);
                var d = new FakeDesk { Fg = U, Target = T, FgAfterCore = M, Policy = "left_for_menu" };
                d.Roots[M] = T;
                var r = RunBurst(FakeBurstEnv(a, d), FakeJob(T));
                var h = a.Holder.Read();
                var b = new PointerState(pre);
                IntPtr bb = PointerState.BaselineFor(M, T, b.Holder.Read(), b.Last.Read(), d.Tick, (long)Native.GetTickCount64(), false);
                add("baseline: a right-click burst publishes no record and is not adopted", true,
                    Code(r) == "ok" && Equals(r["_published"], false) && a.Last.Read()[PointerState.L_VALID] == 0 &&
                    h[PointerState.H_PREV_ADOPT] == 0 && bb == M);
            }
            {
                // A's target activates late after A published; B's next burst adopts A's baseline and is not user_active.
                string pre = SelfTestPrefix();
                var d = new FakeDesk { Fg = U, Target = T };
                var ra = RunBurst(FakeBurstEnv(new PointerState(pre), d), FakeJob(T));
                d.Fg = T; // late self-activation, no input since
                var db = d; // same desk, B's own worker
                var rb = RunBurst(FakeBurstEnv(new PointerState(pre), db), FakeJob(V));
                add("baseline: a burst after an adopted baseline is not user_active", true,
                    Code(ra) == "ok" && Code(rb) == "ok" && db.GateBaseline == U);
            }

            // Swarm review fix 1: a restore skipped as pointer busy is handed back once, as soon as the lock is free,
            // without blocking the caller; input since the wait began (not the busy burst's own) cancels it.
            {
                string pre = SelfTestPrefix();
                IntPtr live = Native.GetDesktopWindow();
                uint tickNow = 1000;
                Func<uint?> tick = () => tickNow;
                int calls = 0;
                Func<IntPtr, Dictionary<string, object>, Dictionary<string, object>> fake = (prev, p) =>
                {
                    calls++;
                    return new Dictionary<string, object> { { "ok", true }, { "restored", true } };
                };
                var ps = new PointerState(pre);
                Dictionary<string, object> late = null;
                Func<int, Dictionary<string, object>> run = holdMs =>
                {
                    var held = new ManualResetEvent(false);
                    var t = HoldPointer(pre, holdMs, holdMs - 50, 0, false, held);
                    var rp = new Dictionary<string, object> { { "hwnd", live.ToInt64() }, { "expected", 0x7ffff0L }, { "lock_wait_ms", 30 } };
                    var skip = HandleRestoreForeground(rp, ps, fake, tick);
                    late = null;
                    var sw = Stopwatch.StartNew();
                    var dt = ScheduleDeferredHandBack(rp, ps, fake, tick, r => late = r);
                    skip["_schedule_ms"] = sw.ElapsedMilliseconds;
                    return new Dictionary<string, object> { { "skip", skip }, { "dt", dt }, { "t", t } };
                };
                Action<Dictionary<string, object>> join = x => { ((Thread)x["dt"]).Join(6000); ((Thread)x["t"]).Join(); };
                var x1 = run(300);
                join(x1);
                var s1 = (Dictionary<string, object>)x1["skip"];
                add("deferred hand-back: a busy skip is restored once the lock is free, without blocking", true,
                    Equals(s1["restored"], false) && Convert.ToInt64(s1["_schedule_ms"]) < 50 &&
                    late != null && Equals(late["restored"], true) && calls == 1);
                calls = 0;
                tickNow = 1000;
                var x2 = run(200);
                tickNow = 1001; // the user typed while the other agent held the pointer (no burst record matches)
                join(x2);
                add("deferred hand-back: cancelled when the user gave input since the wait began", true,
                    late != null && Equals(late["restored"], false) && calls == 0);
            }

            // Swarm review fix 2: B adopts A's baseline mid-burst just after the user clicked into A's target; A ends
            // user_intervened, so B's restore goes to the window the user chose, never to A's baseline.
            {
                string pre = SelfTestPrefix();
                IntPtr Ul = Native.GetDesktopWindow(), Tl = Native.GetWindow(Ul, 5 /* GW_CHILD */);
                var a = new PointerState(pre);
                var b = new PointerState(pre);
                IntPtr restoredTo = IntPtr.Zero;
                Func<IntPtr, Dictionary<string, object>, Dictionary<string, object>> fake = (prev, p) =>
                {
                    restoredTo = prev;
                    return new Dictionary<string, object> { { "ok", true }, { "restored", true } };
                };
                Func<long, uint, Dictionary<string, object>> restoreAt = (gen, tickNow) =>
                {
                    restoredTo = IntPtr.Zero;
                    var rp = new Dictionary<string, object> { { "hwnd", Ul.ToInt64() }, { "expected", 0x7ffff0L },
                        { "adopt_gen", gen }, { "adopt_tick", 1000L }, { "adopt_raw", Tl.ToInt64() } };
                    return HandleRestoreForeground(rp, b, fake, () => tickNow);
                };
                long g1;
                var ga = a.Acquire(0, true, false, 1, 5000, null);
                a.BeginInput(Tl, Ul);
                IntPtr bb = PointerState.BaselineFor(Tl, Tl, b.Holder.Read(), b.Last.Read(), 1000, (long)Native.GetTickCount64(), false, out g1);
                a.SetAdoptable(false);
                a.MarkUserIntervened();
                a.Release(ga);
                var r1 = restoreAt(g1, 1000);
                add("adopted baseline: after the holder ends user_intervened, the restore goes to the user's window", true,
                    Tl != IntPtr.Zero && bb == Ul && g1 > 0 && restoredTo == Tl && r1.ContainsKey("rebased_to"));
                // A clean burst: input published by the adopted generation keeps the baseline; any other input cancels.
                long g2;
                ga = a.Acquire(0, true, false, 1, 5000, null);
                a.BeginInput(Tl, Ul);
                PointerState.BaselineFor(Tl, Tl, b.Holder.Read(), b.Last.Read(), 1000, (long)Native.GetTickCount64(), false, out g2);
                a.PublishLast(2000, new Native.POINT(), Ul);
                a.Release(ga);
                restoreAt(g2, 2000);
                bool kept = restoredTo == Ul;
                var r3 = restoreAt(g2, 2001);
                add("adopted baseline: kept after the holder's own input, cancelled after other input", true,
                    g2 == g1 + 1 && kept && restoredTo == IntPtr.Zero && Equals(r3["restored"], false));
            }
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

        private static string UiaSignature(IntPtr hwnd, int timeoutMs, int runCapMs = -1)
        {
            var sw = Stopwatch.StartNew();
            TreeRead read;
            Exception error;
            if (!RunUia(() => ReadTree(hwnd, 12, 300, timeoutMs, sw, null), runCapMs > 0 ? runCapMs : timeoutMs + 100, out read, out error) ||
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

        // settle: win_act's delay_ms after a step that visibly worked. Returns as soon as nothing has moved for a
        // quiet spell (longer for a longer pause), at the latest after max_ms. Stricter than wait_stable: ANY change
        // but the caret counts, so a spinner keeps the pause running. It watches the window plus its process's windows
        // above it (menus, dropdowns, dialogs). When it cannot see them it says watched:false and the caller sleeps on.
        private const int SettlePollMs = 40;
        private const int SettleMaxWindows = 4;

        internal static int SettleQuietMs(int maxMs) { return Math.Max(150, Math.Min(500, maxMs / 3)); }

        private sealed class QuietTracker
        {
            private readonly int _quietMs;
            private List<PixelFrame> _anchor;
            private string _state;
            private long _since;
            public QuietTracker(int quietMs) { _quietMs = quietMs; }
            // One look at the windows: true once they have matched the first look of this quiet spell for quietMs.
            public bool Feed(string state, List<PixelFrame> frames, Native.RECT? caret, long now)
            {
                bool same = _anchor != null && _state == state && _anchor.Count == frames.Count;
                for (int i = 0; same && i < frames.Count; i++)
                    same = DiffFrames(_anchor[i], frames[i], i == 0 ? caret : null).Changed == 0;
                if (!same) { _anchor = frames; _state = state; _since = now; return false; }
                return now - _since >= _quietMs;
            }
        }

        // The window first, then its process's visible windows above it in z-order.
        private static List<IntPtr> WindowAndPopups(IntPtr hwnd)
        {
            var list = new List<IntPtr> { hwnd };
            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            Native.EnumWindows((h, l) =>
            {
                if (h == hwnd) return false;
                uint p2;
                Native.GetWindowThreadProcessId(h, out p2);
                Native.RECT r;
                if (p2 == pid && Native.IsWindowVisible(h) && !Native.IsCloaked(h) && Native.GetWindowRect(h, out r) &&
                    r.Right > r.Left && r.Bottom > r.Top) list.Add(h);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        private static Dictionary<string, object> HandleSettle(Dictionary<string, object> p)
        {
            IntPtr hwnd = new IntPtr(GetLong(p, "hwnd", 0));
            int maxMs = Math.Max(0, Math.Min(2000, GetInt(p, "max_ms", 0)));
            var sw = Stopwatch.StartNew();
            var tracker = new QuietTracker(SettleQuietMs(maxMs));
            bool quiet = false, watched = true;
            while (!quiet && sw.ElapsedMilliseconds < maxMs)
            {
                if (!Native.IsWindow(hwnd)) { watched = false; break; }
                var windows = WindowAndPopups(hwnd);
                if (windows.Count > SettleMaxWindows) { watched = false; break; }
                var state = new StringBuilder(TitleOf(hwnd));
                var frames = new List<PixelFrame>();
                foreach (IntPtr h in windows)
                {
                    Native.RECT r;
                    Native.GetWindowRect(h, out r);
                    state.Append('|').Append(h.ToInt64()).Append(',').Append(r.Left).Append(',').Append(r.Top);
                    var f = CaptureWithTimeout(h, (int)Math.Max(1, maxMs - sw.ElapsedMilliseconds));
                    if (f == null) { watched = false; break; }
                    frames.Add(f);
                }
                if (!watched) break;
                quiet = tracker.Feed(state.ToString(), frames, CaretRectInWindow(hwnd), sw.ElapsedMilliseconds);
                int left = maxMs - (int)sw.ElapsedMilliseconds;
                if (!quiet && left > 0) Thread.Sleep(Math.Min(SettlePollMs, left));
            }
            return new Dictionary<string, object> { { "ok", true }, { "quiet", quiet }, { "watched", watched }, { "waited_ms", sw.ElapsedMilliseconds } };
        }

        // The pid of the Chromium browser running on this profile folder (0 = not running). Each one owns a hidden
        // message window titled with its user-data-dir; that is how a second launch finds the first.
        private static Dictionary<string, object> HandleBrowserPid(Dictionary<string, object> p)
        {
            string dir = GetStr(p, "user_data_dir", "");
            if (dir.Length == 0) return Err("browser_pid requires user_data_dir");
            IntPtr h = Native.FindWindowEx(Native.HWND_MESSAGE, IntPtr.Zero, "Chrome_MessageWindow", dir);
            uint pid = 0;
            if (h != IntPtr.Zero) Native.GetWindowThreadProcessId(h, out pid);
            return new Dictionary<string, object> { { "ok", true }, { "pid", (int)pid } };
        }

        // How many tabs a browser window's own tab strip shows. Web pages are skipped (they can contain tabs too).
        // Fails rather than guess: callers close a window only on a certain 1.
        private static Dictionary<string, object> HandleBrowserTabs(Dictionary<string, object> p)
        {
            IntPtr hwnd = new IntPtr(GetLong(p, "hwnd", 0));
            if (!Native.IsWindow(hwnd)) return Err("Invalid or closed hwnd");
            var sw = Stopwatch.StartNew();
            int tabs = 0, seen = 0;
            bool complete = true;
            Exception error;
            bool ignored;
            bool done = RunUia(() =>
            {
                var walker = TreeWalker.ControlViewWalker;
                var todo = new Stack<AutomationElement>();
                todo.Push(AutomationElement.FromHandle(hwnd));
                while (todo.Count > 0)
                {
                    if (++seen > 1500 || sw.ElapsedMilliseconds > 1200) { complete = false; break; }
                    var el = todo.Pop();
                    var type = el.Current.ControlType;
                    if (type == ControlType.Document) continue;
                    if (type == ControlType.TabItem) { tabs++; continue; }
                    for (var c = walker.GetFirstChild(el); c != null; c = walker.GetNextSibling(c)) todo.Push(c);
                }
                return true;
            }, 1500, out ignored, out error);
            if (!done || error != null || !complete || tabs == 0) return Err("could not count the tabs" + (error != null ? ": " + error.Message : ""));
            return new Dictionary<string, object> { { "ok", true }, { "tabs", tabs } };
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
                    // RichEdit (Win11 Notepad's RichEditD2DPT) drops a posted WM_CHAR '\r' but makes its line break on
                    // WM_KEYDOWN Return; classic Edit controls need the '\r' char (a posted keydown's translated char
                    // would land after the rest of the text).
                    // cap: act.type_bg_richedit_newline
                    var cls = new StringBuilder(64);
                    Native.GetClassName(target, cls, cls.Capacity);
                    bool keyNewline = cls.ToString().StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase);
                    uint retData = (Native.MapVirtualKey(0x0D, 0) << 16) | 1;
                    for (int ci = 0; ci < inputText.Length; ci++)
                    {
                        char ch = inputText[ci];
                        if (ch == '\r' && ci + 1 < inputText.Length && inputText[ci + 1] == '\n') continue; // CRLF = one break
                        if ((ch == '\n' || ch == '\r') && keyNewline)
                        {
                            PostInput(target, Native.WM_KEYDOWN, (IntPtr)0x0D, (IntPtr)(int)retData);
                            PostInput(target, Native.WM_KEYUP, (IntPtr)0x0D, (IntPtr)unchecked((int)(retData | 0xC0000000u)));
                        }
                        else PostInput(target, Native.WM_CHAR, (IntPtr)(ch == '\n' ? '\r' : ch), IntPtr.Zero);
                    }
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
                return "No picture of this hwnd yet: take coordinates from the one in this reply, or from win_screenshot if there is none";
            Native.RECT bounds;
            if (!Native.GetWindowRect(hwnd, out bounds)) return "Cannot read window bounds";
            var shot = meta.WindowRect;
            if (bounds.Left != shot.Left || bounds.Top != shot.Top || bounds.Right != shot.Right || bounds.Bottom != shot.Bottom)
                return "Window moved/resized since the last win_screenshot (was " + (shot.Right - shot.Left) + "x" +
                    (shot.Bottom - shot.Top) + " at " + shot.Left + "," + shot.Top + ", now " + (bounds.Right - bounds.Left) + "x" +
                    (bounds.Bottom - bounds.Top) + " at " + bounds.Left + "," + bounds.Top +
                    "): take new coordinates from the picture in this reply, or from win_screenshot if there is none";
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
            AgentCursor.Post(pt);

            if (GetBool(p, "burst", false))
            {
                // Real mouse click (SendInput) for surfaces that ignore posted clicks: shell (taskbar, Start),
                // WinUI 3 / GPU canvases, some Electron menus. Same gate and cleanup as drag_bg burst.
                // Swarm plan step 3: this may run on a UIA thread, so only the point (read with el.Current above) and
                // the window rect it was computed from are returned; HandleActCore runs the burst on the command thread.
                bool right = action == "right_click_bg";
                CheckActionDeadline(sw);
                var job = NewBurstJob(hwnd, action, new List<Native.POINT> { pt }, 1, 0,
                    right ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_LEFTDOWN,
                    right ? Native.MOUSEEVENTF_RIGHTUP : Native.MOUSEEVENTF_LEFTUP,
                    action == "double_click_bg" ? 2 : 1, p);
                job.El = useElement ? el : null;
                job.Token = token;
                return new Dictionary<string, object> { { "ok", true }, { "_burst_req", job } };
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
            AgentCursor.Post(ToScreenPoint(origin, scale, points[0].X, points[0].Y));

            if (GetBool(p, "burst", false))
            {
                int estMs = totalMoves * (delayMs > 0 ? Math.Max(delayMs, 16) : 2);
                if (estMs > MaxBurstMs)
                    return Err("drag_bg burst estimated duration (~" + estMs + "ms for " + totalMoves +
                        " moves) exceeds 3500ms cap; lower `steps`/`step_delay_ms` or split into shorter strokes");
                var dragPts = new List<Native.POINT>(points.Count);
                foreach (var wp in points) dragPts.Add(ToScreenPoint(origin, scale, wp.X, wp.Y));
                var job = NewBurstJob(hwnd, "drag_bg", dragPts, steps, delayMs,
                    Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP, 1, p);
                job.EstimateMs = estMs + BurstCleanupEstimateMs;
                return RunBurst(RealBurstEnv(), job);
            }
            return PostDrag(hwnd, points, origin, scale, steps, delayMs);
        }

        private const long MaxBurstMs = 3500;

        // Opt-in atomic SendInput mouse input for surfaces that ignore posted mouse messages: WinUI 3 /
        // DirectInk / GPU canvases (e.g. Win11 Paint) and shell surfaces (taskbar, Start). Strictly gated to
        // unoccluded windows fully on one monitor (any monitor) + user idle; `raise` lifts
        // the target above normal windows (no activation) for the burst and restores its z-order. Aborts
        // immediately on any user key/mouse input without snapping away a user-moved cursor, and restores
        // cursor + foreground afterwards.
        // `burstPts` are screen points. Multi-point = drag stroke (button held across `steps` moves per segment);
        // a single point = click, repeated `clicks` times (2 = double-click).
        // ---- One real cursor, taken in turns (swarm plan step 3) ----

        private const long BurstCleanupEstimateMs = 800; // hand-back wait + two restore attempts + settle + locked GuardFocus

        // One burst: what to send and the window geometry its points were computed from.
        private sealed class BurstJob
        {
            public IntPtr Hwnd;
            public string Action, Token = "";
            public List<Native.POINT> Pts;
            public int Steps, DelayMs, Clicks;
            public uint Down, Up;
            public bool Raise;
            public long ExpectPid;
            public bool HaveRect;
            public Native.RECT Rect;        // GetWindowRect when the points were computed (`moved` check)
            public Native.RECT VisRect;     // visible rect the gate checked
            public AutomationElement El;    // token burst: its point is re-read under the lock after a wait
            public int PointerWaitMs = 4000;
            public long EstimateMs;
            public ZOrderLift Lift;
            public double GateMs;
        }

        private static BurstJob NewBurstJob(IntPtr hwnd, string action, List<Native.POINT> pts, int steps, int delayMs,
            uint down, uint up, int clicks, Dictionary<string, object> p)
        {
            var job = new BurstJob
            {
                Hwnd = hwnd, Action = action, Pts = pts, Steps = steps, DelayMs = delayMs, Down = down, Up = up, Clicks = clicks,
                Raise = GetBool(p, "raise", false), ExpectPid = GetLong(p, "expect_pid", 0),
                PointerWaitMs = Math.Max(0, Math.Min(10000, GetInt(p, "pointer_wait_ms", 4000))), // cap: act.pointer_wait_ms
                EstimateMs = 10 + Math.Max(5, delayMs) + clicks * 50 + BurstCleanupEstimateMs
            };
            Native.RECT r;
            job.HaveRect = Native.GetWindowRect(hwnd, out r);
            job.Rect = r;
            return job;
        }

        // What the core leaves for the publish decision (read after its settle wait).
        private sealed class BurstSettle
        {
            public bool CursorOk;
            public Native.POINT Cur;
            public IntPtr Fg;
            public uint? Tick;
        }

        // Everything RunBurst touches outside itself, so --selftest can drive the ordering with fakes.
        private sealed class BurstEnv
        {
            public PointerState Ptr;
            public Func<IntPtr> Fg;
            public Func<IntPtr, bool, IntPtr> Baseline;            // (raw fg, selfHolder) -> baseline
            public Func<IntPtr, IntPtr> RootOf;
            public Func<uint?> Tick;
            public Func<bool> AnyHeld;
            public Func<BurstJob, string> WindowGone;               // null = still the window the caller checked
            public Func<IntPtr, Native.RECT?> WindowRect;
            public Func<BurstJob, int, bool> RefreshPoint;          // token burst, capped; false = refuse
            public Action<int> RefreshProbe;                        // capped
            public Func<BurstJob, IntPtr, long[], Dictionary<string, object>> Gate;   // gates + idle precheck (+ raise)
            public Func<BurstJob, IntPtr, Action, Action<uint>, BurstSettle, Dictionary<string, object>> Core;
            public Func<Dictionary<string, object>, IntPtr, IntPtr, bool, GuardOutcome> Guard;
            public Action<uint> ButtonUp;
            public Action<int> Sleep;
        }

        private static BurstEnv _realBurstEnv;
        private static BurstEnv RealBurstEnv()
        {
            if (_realBurstEnv != null) return _realBurstEnv;
            _realBurstEnv = new BurstEnv
            {
                Ptr = Pointer,
                Fg = Native.GetForegroundWindow,
                Baseline = BaselineForeground,
                RootOf = RootOwner,
                Tick = Native.LastInputTick,
                AnyHeld = Native.AnyModifierOrMouseHeld,
                WindowGone = job =>
                {
                    if (job.ExpectPid <= 0) return null;
                    return WindowGoneReason(job.Hwnd, job.ExpectPid, Native.IsWindow, Native.ResolvedWindowPid,
                        Native.IsUnresolvedUwpFrame, pid => !string.IsNullOrEmpty(Native.GetExePath(pid)));
                },
                WindowRect = h => { Native.RECT r; return Native.GetWindowRect(h, out r) ? (Native.RECT?)r : null; },
                RefreshPoint = (job, capMs) =>
                {
                    var el = job.El;
                    Rect rect;
                    Exception error;
                    if (!RunUia(() => el.Current.BoundingRectangle, capMs, out rect, out error) || error != null || rect.IsEmpty) return false;
                    job.Pts = new List<Native.POINT> { ElementCenter(rect) };
                    Native.RECT wr;
                    job.HaveRect = Native.GetWindowRect(job.Hwnd, out wr);
                    job.Rect = wr;
                    return true;
                },
                RefreshProbe = capMs =>
                {
                    var c = _actCtx;
                    if (c == null || !c.Verify) return;
                    var pr = TakeProbeCapped(c.Hwnd, c.Probe, capMs);
                    if (pr == null) c.ProbeMissed = true; else c.Probe = pr;
                },
                Gate = BurstGate,
                Core = SendBurstCore,
                Guard = (res, hwnd, baseline, noRestore) => GuardFocus(res, hwnd, baseline, noRestore),
                ButtonUp = SendButtonUp,
                Sleep = Thread.Sleep
            };
            return _realBurstEnv;
        }

        // Opt-in atomic SendInput mouse input for surfaces that ignore posted mouse messages: WinUI 3 / DirectInk / GPU
        // canvases (e.g. Win11 Paint) and shell surfaces (taskbar, Start). Strictly gated to unoccluded windows fully on
        // one monitor (any monitor) + user idle; `raise` lifts the target above normal windows (no
        // activation) for the burst and restores its z-order. Aborts on any user key/mouse input without snapping away a
        // user-moved cursor, and restores cursor + foreground afterwards. Multi-point = drag stroke; one point = click.
        //
        // Swarm plan step 3: the real cursor is taken in turns through the RealPointer lock. After acquiring, in order:
        // (1) refresh the token point and the effect probe only if we waited, (2) final pid/rect check, (3) baseline,
        // (4) gates + idle precheck. The lock covers input, cursor restore, hand-back, one locked GuardFocus and the
        // z-order restore; effect polling runs after release.
        private static Dictionary<string, object> RunBurst(BurstEnv env, BurstJob job)
        {
            var lockSw = Stopwatch.StartNew();
            var ps = env.Ptr;
            var grant = ps.Acquire(job.PointerWaitMs, true, true, AgentLabelNum(), job.EstimateMs, env.ButtonUp);
            double lockMs = lockSw.Elapsed.TotalMilliseconds;
            if (!grant.Ok)
            {
                var busy = ErrCode("pointer_busy", job.Action + " burst refused: the real pointer is in use by " +
                    (grant.BusyAgent ?? "another agent") +
                    (grant.BusyRemainingMs > 0 ? " for about " + grant.BusyRemainingMs + "ms more" : " (waited " + grant.WaitedMs + "ms)") +
                    ". Nothing was sent; retry shortly or use a non-burst route.");
                busy["busy_agent"] = grant.BusyAgent;
                busy["pointer_wait_ms"] = grant.WaitedMs;
                if (grant.Waited) busy["_burst_baseline"] = env.Baseline(env.Fg(), false);
                return busy;
            }
            Dictionary<string, object> res;
            IntPtr baseline = IntPtr.Zero;
            bool zBack = false;
            var heldSw = Stopwatch.StartNew();
            try
            {
                res = RunBurstLocked(env, job, grant, ref baseline);
            }
            finally
            {
                // After the core's restore and the locked GuardFocus, put the window back in z-order, then release.
                if (job.Lift != null) zBack = job.Lift.Restore();
                ps.Release(grant);
            }
            if (job.Raise && !res.ContainsKey("z_restored"))
            {
                res["raised"] = job.Lift != null;
                if (job.Lift != null) { res["z_restored"] = zBack; res["raise_method"] = job.Lift.Method; }
            }
            if (grant.Waited) res["pointer_wait_ms"] = grant.WaitedMs;
            if (grant.Abandoned) res["pointer_abandoned"] = true;
            if (baseline != IntPtr.Zero && !res.ContainsKey("_burst_baseline")) res["_burst_baseline"] = baseline;
            if (job.GateMs > 0) AddT(res, "gate", job.GateMs);
            AddT(res, "lock", lockMs);
            return res;
        }

        private static Dictionary<string, object> RunBurstLocked(BurstEnv env, BurstJob job, PointerState.Grant grant, ref IntPtr baseline)
        {
            var ps = env.Ptr;
            // (1) Refresh only after a wait: the token point (capped RunUia read, no input) and the effect probe.
            if (grant.Waited)
            {
                if (job.El != null && !env.RefreshPoint(job, 200))
                {
                    baseline = env.Baseline(env.Fg(), true);
                    return ErrCode("uia_timeout", job.Action + " burst refused: re-reading the target point after waiting " +
                        grant.WaitedMs + "ms for the pointer timed out. Nothing was sent; re-read the tree before retrying.");
                }
                if (env.RefreshProbe != null) env.RefreshProbe(150);
            }
            // (2) Final check: still the window the caller checked, at the rect the points were computed from.
            string gone = env.WindowGone(job);
            if (gone != null)
            {
                baseline = env.Baseline(env.Fg(), true);
                var d = ErrCode("window_gone", "window_gone: window " + job.Hwnd.ToInt64() + " is not the window you opened (" + gone + "). Nothing was sent.");
                d["next"] = "Re-open it with win_open, or find it again with win_list.";
                return d;
            }
            Native.RECT? nowRect = env.WindowRect(job.Hwnd);
            if (job.HaveRect && (!nowRect.HasValue || !SameRect(nowRect.Value, job.Rect)))
            {
                baseline = env.Baseline(env.Fg(), true);
                var r = nowRect.HasValue ? nowRect.Value : default(Native.RECT);
                return ErrCode("moved", job.Action + " burst refused: the window moved or resized while waiting for the pointer (was " +
                    job.Rect.Left + "," + job.Rect.Top + " " + (job.Rect.Right - job.Rect.Left) + "x" + (job.Rect.Bottom - job.Rect.Top) +
                    ", now " + r.Left + "," + r.Top + " " + (r.Right - r.Left) + "x" + (r.Bottom - r.Top) +
                    "). Nothing was sent; re-read the window and retry.");
            }
            // (3) Baseline, right before the gates; used for the hand-back, the locked GuardFocus, the late check and
            // the LastBurst record. LastBurst is copied now and used by the idle precheck.
            baseline = env.Baseline(env.Fg(), true);
            long[] snap = ps.Last.Read();
            // (4) Occlusion gate and idle precheck.
            var refusal = env.Gate(job, baseline, snap);
            if (refusal != null) return refusal;

            IntPtr bl = baseline;
            var settle = new BurstSettle();
            // A right-click leaves focus with its menu: never adoptable, even mid-burst.
            var res = env.Core(job, bl,
                () => ps.BeginInput(env.RootOf(job.Hwnd), bl, job.Down != Native.MOUSEEVENTF_RIGHTDOWN),
                f => ps.SetButton(f), settle);
            object bfo;
            if (!res.TryGetValue("_burst_focus", out bfo) || !(bfo is BurstFocus)) return res; // no input was sent
            var bf = (BurstFocus)bfo;
            // One locked GuardFocus (Alt unlock allowed when the user is idle); its outcome rebuilds the step's focus.
            // A right-click menu keeps focus here (closing it before the effect poll would hide the menu).
            var g = env.Guard(res, job.Hwnd, bl, bf.Policy == "user_intervened" || bf.Policy == "left_for_menu");
            uint? tickPub = settle.Tick;
            if (g.AltTapped) { env.Sleep(20); tickPub = env.Tick(); }
            res["_burst_focus"] = new BurstFocus(bf.Policy, bf.Attempted || g.Attempted, bf.FgBefore, g.Sampled ? g.FinalFg : bf.Settled);
            bool publish = PointerState.ShouldPublish(settle.CursorOk, bf.Policy, env.Fg(), bl, env.AnyHeld(), env.Tick(), tickPub);
            if (publish) ps.PublishLast(tickPub.Value, settle.Cur, bl);
            else ps.SetAdoptable(false);
            if (bf.Policy == "user_intervened") ps.MarkUserIntervened(); // a baseline adopted from this burst is stale
            res["_published"] = publish;
            return res;
        }

        private static bool SameRect(Native.RECT a, Native.RECT b)
        {
            return a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;
        }

        // Gate + idle precheck under the lock. `raise` lifts the target only after the idle and point checks.
        private static Dictionary<string, object> BurstGate(BurstJob job, IntPtr baseline, long[] snap)
        {
            Native.RECT wRect;
            if (!Native.GetVisibleWindowRect(job.Hwnd, out wRect)) return Err(job.Action + " burst: cannot read window rect");
            job.VisRect = wRect;
            var gateSw = Stopwatch.StartNew();
            var gate = CheckDesktopGate(job.Hwnd, wRect, true);
            job.GateMs = gateSw.Elapsed.TotalMilliseconds;
            if (gate != null && gate.Code == "occluded" && job.Raise)
            {
                // Idle + point checks before lifting, so a refused burst never flashes the target over the user's windows.
                var pre = BurstPreCheck(job.Action, wRect, job.Pts, snap, baseline);
                if (pre != null) return pre;
                job.Lift = ZOrderLift.Raise(job.Hwnd);
                gate = CheckDesktopGate(job.Hwnd, wRect, true);
                if (gate != null)
                {
                    bool back = job.Lift.Restore();
                    job.Lift = null;
                    var refusal = GateRefusal(job.Action + " burst", gate, true);
                    refusal["z_restored"] = back;
                    return refusal;
                }
            }
            if (gate != null) return GateRefusal(job.Action + " burst", gate, false);
            return BurstPreCheck(job.Action, wRect, job.Pts, snap, baseline);
        }

        // User-idle and point-inside-window checks. Input is discounted as a burst's own only when tick, cursor and
        // foreground (this burst's baseline, possibly adopted) all equal the LastBurst snapshot taken under the lock.
        private static Dictionary<string, object> BurstPreCheck(string action, Native.RECT wRect, List<Native.POINT> burstPts,
            long[] snap, IntPtr baseline)
        {
            Native.POINT savedCursor;
            bool haveCursor = Native.GetCursorPos(out savedCursor);
            uint? idle = Native.IdleMs();
            uint? lastTick = Native.LastInputTick();
            bool onlyOurLastBurst = PointerState.OnlyOurLastBurst(snap, lastTick, haveCursor, savedCursor, baseline);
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

        // The stroke itself, under the pointer lock. `fgBefore` is the burst's baseline (read after the lock);
        // `beforeFirstInput` publishes this holder and invalidates LastBurst; `button` tracks a held button.
        private static Dictionary<string, object> SendBurstCore(BurstJob job, IntPtr fgBefore, Action beforeFirstInput,
            Action<uint> button, BurstSettle settle)
        {
            {
                IntPtr hwnd = job.Hwnd;
                string action = job.Action;
                List<Native.POINT> burstPts = job.Pts;
                int steps = job.Steps, delayMs = job.DelayMs, clicks = job.Clicks;
                uint downFlag = job.Down, upFlag = job.Up;
                Native.POINT savedCursor;
                bool haveCursor = Native.GetCursorPos(out savedCursor);
                uint targetPid;
                Native.GetWindowThreadProcessId(hwnd, out targetPid);
                var screenPts = burstPts;

                int vx = Native.GetSystemMetrics(76); // SM_XVIRTUALSCREEN
                int vy = Native.GetSystemMetrics(77); // SM_YVIRTUALSCREEN
                int vw = Math.Max(1, Native.GetSystemMetrics(78) - 1); // SM_CXVIRTUALSCREEN - 1
                int vh = Math.Max(1, Native.GetSystemMetrics(79) - 1); // SM_CYVIRTUALSCREEN - 1
                int sz = Marshal.SizeOf(typeof(Native.MOUSE_ONLY_INPUT));
                var burstSw = Stopwatch.StartNew();
                long lastInputAt = 0; // burstSw ms of the last SendInput/SetCursorPos (the settle tick waits 20 ms past it)
                Func<Native.POINT, uint, bool> sendAbs = (pt, flags) =>
                {
                    lastInputAt = burstSw.ElapsedMilliseconds;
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
                // Refactor plan 2026-12-10 step 2: the cleanup's focus decision travels to HandleAct on every
                // return that ran cleanup (`ret` is the dictionary being returned; the finally block tags it).
                Dictionary<string, object> ret = null;
                bool leftForMenu = false, userIntervened = false, otherWindow = false, handBackAttempted = false;
                IntPtr settledFg = IntPtr.Zero;
                Native.POINT lastSp = screenPts[0];
                double cleanupMs = 0, inputMs = 0;
                int sent = 0;
                try
                {
                    if (beforeFirstInput != null) beforeFirstInput();
                    AgentCursor.Post(screenPts[0]);
                    if (!sendAbs(screenPts[0], Native.MOUSEEVENTF_MOVE)) return ret = Err(action + " burst: SendInput move failed");
                    Thread.Sleep(Math.Max(5, delayMs));
                    for (int click = 0; click < clicks; click++)
                    {
                    if (click > 0) Thread.Sleep(40); // well inside the system double-click time
                    if (Native.AnyUserInterruptKeyHeld()) return ret = Delivered(ErrCode("user_interrupted", action + " burst interrupted by user input (button released, cursor restored); retry when the user is idle"), click);
                    Native.POINT preDownCur;
                    if (Native.GetCursorPos(out preDownCur) &&
                        (Math.Abs(preDownCur.X - lastSp.X) > 24 || Math.Abs(preDownCur.Y - lastSp.Y) > 24))
                    {
                        userMovedMouse = true;
                        return ret = Delivered(ErrCode("user_interrupted", action + " burst interrupted by user mouse movement (button released; cursor left where the user moved it); retry when the user is idle"), click);
                    }
                    if (!PointHitsTarget(hwnd, screenPts[0]))
                    {
                        var tc = ErrCode("target_changed", action + " burst stopped before " + (click == 0 ? "pressing" : "click " + (click + 1) +
                            " (" + click + " click(s) already delivered)") +
                            ": another window (a popup or dialog?) is now under the point. Re-read the screen before retrying.");
                        tc["clicks_delivered"] = click;
                        return ret = tc;
                    }
                    // MOVE with the press: the button goes down exactly at the checked point, not where the cursor drifted.
                    if (button != null) button(upFlag); // published before the press, so a successor can lift it
                    if (!sendAbs(screenPts[0], downFlag | Native.MOUSEEVENTF_MOVE)) return ret = Err(action + " burst: SendInput down failed");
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
                                return ret = Partial(Err(action + " burst aborted: exceeded 3500ms stroke time cap (button released and cursor restored)"));
                            if (Native.AnyUserInterruptKeyHeld())
                                return ret = Partial(ErrCode("user_interrupted", action + " burst interrupted by user input (button released, cursor restored); retry when the user is idle"));
                            Native.POINT curNow;
                            if (Native.GetCursorPos(out curNow) &&
                                (Math.Abs(curNow.X - lastSp.X) > 24 || Math.Abs(curNow.Y - lastSp.Y) > 24))
                            {
                                userMovedMouse = true;
                                return ret = Partial(ErrCode("user_interrupted", action + " burst interrupted by user mouse movement (button released; cursor left where the user moved it); retry when the user is idle"));
                            }

                            double frac = (double)step / steps;
                            var pt = new Native.POINT
                            {
                                X = (int)Math.Round(st.X + (en.X - st.X) * frac),
                                Y = (int)Math.Round(st.Y + (en.Y - st.Y) * frac)
                            };
                            if (!sendAbs(pt, Native.MOUSEEVENTF_MOVE)) return ret = Partial(Err(action + " burst: SendInput move failed"));
                            AgentCursor.Post(pt);
                            lastSp = pt;
                            sent++;
                        }
                    }
                    // Keep downSent set if the release fails, so the finally block retries it.
                    if (!sendAbs(lastSp, upFlag)) return ret = Err(action + " burst: SendInput button release failed");
                    downSent = false;
                    if (button != null) button(0);
                    }
                    completed = true;
                }
                finally
                {
                    double cleanupStart = burstSw.Elapsed.TotalMilliseconds;
                    inputMs = cleanupStart;
                    if (downSent) sendAbs(lastSp, upFlag);
                    if (button != null) button(0);
                    if (haveCursor && !userMovedMouse) { Native.SetCursorPos(savedCursor.X, savedCursor.Y); lastInputAt = burstSw.ElapsedMilliseconds; }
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
                        else if (nowPid != targetPid) { focusNote = "focus moved to another process (not restored)"; otherWindow = true; }
                        else if (downFlag == Native.MOUSEEVENTF_RIGHTDOWN) { focusNote = "right-click: focus left with the menu"; leftForMenu = true; }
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
                                if (curPid != targetPid) { focusNote = "focus moved to another window (not restored)"; otherWindow = true; break; }
                                // Second attempt only if nobody has touched the mouse/keyboard since our input: a
                                // user click into the target during the re-check must not be undone.
                                uint? idleNow = Native.IdleMs();
                                if (attempt > 0 && (!idleNow.HasValue || idleNow.Value < 40 || Native.AnyModifierOrMouseHeld()))
                                {
                                    focusNote = "the user is active in the target; focus left there";
                                    userIntervened = true;
                                    break;
                                }
                                handBackAttempted = true;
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
                    // Our own SendInput/SetCursorPos timestamps lag: read the settle tick no earlier than 20 ms after
                    // the last of them (the hand-back poll above usually covers it). RunBurst publishes the LastBurst
                    // record from this only if the stroke completed, the cursor is back, and focus is on the baseline.
                    long sinceInput = burstSw.ElapsedMilliseconds - lastInputAt;
                    if (sinceInput < 20) Thread.Sleep((int)(20 - sinceInput));
                    Native.POINT settledCur = default(Native.POINT);
                    bool settledCursorOk = completed && haveCursor && Native.GetCursorPos(out settledCur) &&
                        Math.Abs(settledCur.X - savedCursor.X) <= 2 && Math.Abs(settledCur.Y - savedCursor.Y) <= 2;
                    settledFg = Native.GetForegroundWindow();
                    if (settle != null)
                    {
                        settle.Tick = Native.LastInputTick();
                        settle.CursorOk = settledCursorOk;
                        settle.Cur = settledCur;
                        settle.Fg = settledFg;
                    }
                    // Measured after cleanup settles, whatever the path: true when focus ended somewhere else
                    // (right-click menu, Start, a window of another process the click opened, a refused restore).
                    focusTaken = fgBefore != IntPtr.Zero && settledFg != fgBefore;
                    focusRestored = restoreTried && !focusTaken;
                    if (focusTaken && focusNote == null) focusNote = "focus moved after the burst";
                    cleanupMs = burstSw.Elapsed.TotalMilliseconds - cleanupStart;
                    if (ret != null) ret["_burst_focus"] = new BurstFocus(BurstFocusPolicy(leftForMenu, userIntervened, otherWindow), handBackAttempted, fgBefore, settledFg);
                }
                var okRes = new Dictionary<string, object>
                {
                    { "ok", true }, { "action", action }, { "delivery", "burst" },
                    { "points_sent", sent }, { "clicks", clicks }, { "target_hwnd", hwnd.ToInt64() },
                    { "focus_changed", focusTaken }, { "focus_restored", focusRestored }
                };
                if (focusTaken && focusNote != null) okRes["focus_note"] = focusNote;
                okRes["_burst_focus"] = new BurstFocus(BurstFocusPolicy(leftForMenu, userIntervened, otherWindow), handBackAttempted, fgBefore, settledFg);
                AddT(okRes, "input", inputMs);
                AddT(okRes, "cleanup", cleanupMs); // release, cursor restore, focus hand-back wait, settle
                return okRes;
            }
        }

        private static Dictionary<string, object> PostDrag(IntPtr hwnd, List<Native.POINT> points, Native.POINT origin,
            double scale, int steps, int delayMs)
        {
            var screen0 = ToScreenPoint(origin, scale, points[0].X, points[0].Y);
            IntPtr target = DeepestChildAtPoint(hwnd, screen0);
            for (int i = 0; i < points.Count; i++)
            {
                var point = ToScreenPoint(origin, scale, points[i].X, points[i].Y);
                if (!Native.ScreenToClient(target, ref point)) return Err("Cannot convert drag coordinates for target window");
                if (point.X < short.MinValue || point.X > short.MaxValue || point.Y < short.MinValue || point.Y > short.MaxValue)
                    return Err("drag_bg coordinates are outside the target's mouse message range");
                points[i] = point;
            }

            IntPtr last = PackPoint(points[0]);
            int toScreenX = screen0.X - points[0].X, toScreenY = screen0.Y - points[0].Y; // overlay: the stroke in screen px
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
                        AgentCursor.Post(point.X + toScreenX, point.Y + toScreenY);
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
            AgentCursor.Post(pt);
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
            if (menu == IntPtr.Zero) return InvokeUiaMenu(hwnd, parts, GetInt(p, "timeout_ms", 2000)); // cap: act.menu_uia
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

        // No classic menu (WinUI/UWP, e.g. Win11 Notepad): walk the path through UIA MenuItems in one step. Each
        // level is expanded (or invoked) and the next label awaited, so the app's own menu stays open; it may take
        // the foreground while it does, and HandleAct's focus guard hands it back once the step ends.
        private static Dictionary<string, object> InvokeUiaMenu(IntPtr hwnd, List<string> parts, int timeoutMs)
        {
            timeoutMs = Math.Max(200, Math.Min(8000, timeoutMs));
            AutomationElement root;
            try { root = AutomationElement.FromHandle(hwnd); }
            catch (Exception e) { return Err("Window has no classic Win32 menu and UIA could not read it: " + e.Message); }
            int pid = (int)Native.ResolvedWindowPid(hwnd);
            for (int depth = 0; depth < parts.Count; depth++)
            {
                string label = parts[depth].Trim();
                var sw = Stopwatch.StartNew();
                AutomationElement item = FindUiaMenuItem(root, pid, label);
                while (item == null && depth > 0 && sw.ElapsedMilliseconds < timeoutMs)
                {
                    Thread.Sleep(25);
                    item = FindUiaMenuItem(root, pid, label);
                }
                if (item == null)
                    return Err(depth == 0
                        ? "Window has no classic Win32 menu and no UIA menu item '" + label + "'; use win_tree and invoke"
                        : "Menu item not found after opening '" + parts[depth - 1].Trim() + "': " + label);
                try { if (!item.Current.IsEnabled) return Err("Menu item is disabled: " + label); } catch { }
                bool last = depth == parts.Count - 1;
                try
                {
                    object pat;
                    if (!last && item.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) ((ExpandCollapsePattern)pat).Expand();
                    else if (item.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) ((InvokePattern)pat).Invoke();
                    else if (item.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) ((ExpandCollapsePattern)pat).Expand();
                    else return Err("Menu item cannot be invoked or expanded: " + label);
                }
                catch (Exception e) { return Err("Menu item '" + label + "' failed: " + e.Message); }
                if (last) return new Dictionary<string, object> { { "ok", true }, { "action", "menu" }, { "route", "uia" } };
            }
            return Err("menu_path must identify a command");
        }

        private static readonly Condition MenuItemCondition =
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem);

        // A WinUI menu's items live in the window's own tree or in a popup host window of the same process.
        private static AutomationElement FindUiaMenuItem(AutomationElement root, int pid, string label)
        {
            var hit = MatchMenuItem(root, label);
            if (hit != null || pid == 0) return hit;
            try
            {
                int rootHwnd = root.Current.NativeWindowHandle;
                var tops = AutomationElement.RootElement.FindAll(TreeScope.Children,
                    new PropertyCondition(AutomationElement.ProcessIdProperty, pid));
                foreach (AutomationElement top in tops)
                {
                    try { if (top.Current.NativeWindowHandle == rootHwnd) continue; } catch { }
                    hit = MatchMenuItem(top, label);
                    if (hit != null) return hit;
                }
            }
            catch { }
            return null;
        }

        // Exact label first ("Save" must not pick "Save as"); else the first item whose name starts with it.
        private static AutomationElement MatchMenuItem(AutomationElement scope, string label)
        {
            string want = NormMenuName(label);
            try
            {
                AutomationElement prefix = null;
                foreach (AutomationElement e in scope.FindAll(TreeScope.Descendants, MenuItemCondition))
                {
                    string n;
                    try { if (e.Current.IsOffscreen) continue; n = NormMenuName(e.Current.Name); } catch { continue; }
                    if (n == want) return e;
                    if (prefix == null && n.StartsWith(want + " ", StringComparison.Ordinal)) prefix = e;
                }
                return prefix;
            }
            catch { return null; }
        }

        private static string NormMenuName(string s)
        {
            return MenuLabel(s ?? "").Replace("…", "").Replace("...", "").Trim().ToLowerInvariant();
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
            // Pictures of one window keep one size unless the caller asks for another, so their coordinates agree.
            ScreenshotMeta last;
            int maxDim = Math.Max(256, Math.Min(2048, GetInt(p, "max_dim", ScreenshotByHwnd.TryGetValue(hwndVal, out last) ? last.MaxDim : 1024)));
            string outFile = GetStr(p, "out_file", "");
            Dictionary<string, object> error;
            using (var shot = CaptureShot(new IntPtr(hwndVal), "screenshot", out error))
            {
                if (shot == null) return error;
                var meta = shot.MetaFor(maxDim);
                var result = new Dictionary<string, object>
                {
                    { "ok", true }, { "orig_width", shot.Width }, { "orig_height", shot.Height },
                    { "width", shot.Scaled(shot.Width, meta) }, { "height", shot.Scaled(shot.Height, meta) },
                    { "scale", meta.Scale }, { "client_offset_x", meta.ClientOffsetX },
                    { "client_offset_y", meta.ClientOffsetY }, { "capture_method", shot.Method }
                };
                Bitmap finalBmp = shot.Render(meta, InterpolationMode.HighQualityBicubic);
                try
                {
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
                    if (!ReferenceEquals(finalBmp, shot.Raw)) finalBmp.Dispose();
                }
                ScreenshotByHwnd[hwndVal] = meta;
                return result;
            }
        }

        // One full-size capture of a window plus what maps its pixels to the screen.
        private sealed class Shot : IDisposable
        {
            public Bitmap Raw;
            public Native.RECT Rect;
            public int OffsetX, OffsetY; // client origin inside the window
            public int SrcW, SrcH;       // the part of Raw that was drawn (see PrintedSize)
            public string Method;
            public int Width { get { return Rect.Right - Rect.Left; } }
            public int Height { get { return Rect.Bottom - Rect.Top; } }

            public ScreenshotMeta MetaFor(int maxDim)
            {
                return new ScreenshotMeta
                {
                    Scale = Math.Min(1.0, (double)maxDim / Math.Max(Width, Height)), MaxDim = maxDim,
                    ClientOffsetX = OffsetX, ClientOffsetY = OffsetY, WindowRect = Rect
                };
            }

            public int Scaled(int px, ScreenshotMeta meta) { return Math.Max(1, (int)Math.Round(px * meta.Scale)); }

            // Raw itself when nothing needs resizing, else a new bitmap the caller disposes.
            public Bitmap Render(ScreenshotMeta meta, InterpolationMode mode)
            {
                if (meta.Scale >= 1.0 && SrcW == Width && SrcH == Height) return Raw;
                int tw = Scaled(Width, meta), th = Scaled(Height, meta);
                var bmp = new Bitmap(tw, th, PixelFormat.Format32bppRgb);
                using (var g = Graphics.FromImage(bmp))
                {
                    g.InterpolationMode = mode;
                    g.DrawImage(Raw, new Rectangle(0, 0, tw, th), new Rectangle(0, 0, SrcW, SrcH), GraphicsUnit.Pixel);
                }
                return bmp;
            }

            public void Dispose() { if (Raw != null) Raw.Dispose(); }
        }

        private static Shot CaptureShot(IntPtr hwnd, string what, out Dictionary<string, object> error)
        {
            error = null;
            if (!Native.IsWindow(hwnd)) { error = Err("Invalid or closed hwnd"); return null; }
            if (Native.IsIconic(hwnd)) { error = Err("Window is minimized; restore before screenshot"); return null; }
            Native.RECT rc;
            if (!Native.GetWindowRect(hwnd, out rc)) { error = Err("Cannot read window bounds"); return null; }
            int w = rc.Right - rc.Left;
            int h = rc.Bottom - rc.Top;
            if (w <= 0 || h <= 0) { error = Err("Window has empty bounds"); return null; }
            var origin = new Native.POINT();
            if (!Native.ClientToScreen(hwnd, ref origin)) { error = Err("Cannot read window client origin"); return null; }
            if (Native.IsHungAppWindow(hwnd)) { error = NotResponding(hwnd, what); return null; }

            // GDI draws RGB pixels and can leave their alpha bytes unset.
            var shot = new Shot
            {
                Raw = new Bitmap(w, h, PixelFormat.Format32bppRgb), Rect = rc, OffsetX = origin.X - rc.Left,
                OffsetY = origin.Y - rc.Top, SrcW = w, SrcH = h, Method = "print_window"
            };
            bool keep = false;
            try
            {
                bool printed;
                using (var g = Graphics.FromImage(shot.Raw))
                {
                    IntPtr hdc = g.GetHdc();
                    try { printed = Native.PrintWindow(hwnd, hdc, Native.PW_RENDERFULLCONTENT); }
                    finally { g.ReleaseHdc(hdc); }
                }
                if (!printed || IsBlackFrame(shot.Raw))
                {
                    if (!Native.IsWindow(hwnd)) { error = Err("Window closed during screenshot"); return null; }
                    if (Native.IsIconic(hwnd)) { error = Err("Window minimized during screenshot"); return null; }
                    Native.RECT visBounds;
                    if (!Native.GetVisibleWindowRect(hwnd, out visBounds)) { error = Err("Cannot read window bounds"); return null; }
                    var gate = CheckDesktopGate(hwnd, visBounds, true);
                    if (gate != null)
                    {
                        error = GateRefusal("PrintWindow returned black/failed; BitBlt fallback (would capture another window)", gate, false, false);
                        return null;
                    }
                    if (!CopyDesktopPixels(shot.Raw, rc, visBounds)) { error = Err("PrintWindow produced no usable image and BitBlt failed"); return null; }
                    shot.Method = "bitblt_fallback";
                }
                // PrintWindow draws at the window's physical size, top-left. On a monitor whose DPI differs from the
                // system DPI this system-aware worker's rect is scaled, so stretch the drawn part over the whole
                // frame: screenshot pixels then map through `scale` to the same screen points clicks use.
                else PrintedSize(hwnd, shot.Raw, ref shot.SrcW, ref shot.SrcH);
                keep = true;
                return shot;
            }
            finally { if (!keep) shot.Dispose(); }
        }

        // ---- win_act's after picture ----
        // A small JPEG of the window once it has stopped repainting, so the agent sees its action's result in the same
        // reply. It runs on a background thread so it can share the time the UIA diff takes anyway.
        private const int AfterImageDim = 768;      // first picture of a window; later ones reuse that window's last size
        private const long AfterImageQuality = 80;
        private const int AfterSettlePollMs = 30;
        private const int AfterSettleMaxMs = 150;   // an app that never holds still (a game) gets its latest frame
        private const int AfterImageWaitMs = 1500;
        private static readonly ConcurrentDictionary<long, byte> _afterCapturing = new ConcurrentDictionary<long, byte>();

        private sealed class AfterImage
        {
            public long Hwnd;
            public ScreenshotMeta Meta;
            public Dictionary<string, object> Result;
        }

        private static Task<AfterImage> StartAfterImage(Dictionary<string, object> p)
        {
            IntPtr hwnd = new IntPtr(GetLong(p, "hwnd", 0));
            var gone = CheckWindowGone(p);
            if (gone != null) return Task.FromResult(new AfterImage { Result = gone });
            long key = hwnd.ToInt64();
            // A capture that outlived its wait keeps its bitmap until PrintWindow returns: never pile up more.
            if (!_afterCapturing.TryAdd(key, 0)) return Task.FromResult(new AfterImage { Result = ErrCode("capture_busy", "an earlier capture of this window has not returned") });
            return Task.Run(() =>
            {
                try { return TakeAfterImage(hwnd); }
                catch (Exception ex) { return new AfterImage { Result = Err(ex.Message) }; }
                finally { byte ignored; _afterCapturing.TryRemove(key, out ignored); }
            });
        }

        // A modal dialog (its owner is disabled) is a separate window the owner's capture does not show, and the only
        // thing the agent can act on next: picture that instead.
        private static IntPtr ModalOrSelf(IntPtr hwnd)
        {
            if (!Native.IsWindow(hwnd) || Native.IsWindowEnabled(hwnd)) return hwnd;
            IntPtr popup = Native.GetWindow(hwnd, Native.GW_ENABLEDPOPUP);
            return popup != IntPtr.Zero && Native.IsWindowVisible(popup) && !Native.IsCloaked(popup) ? popup : hwnd;
        }

        private static AfterImage TakeAfterImage(IntPtr parent)
        {
            var sw = Stopwatch.StartNew();
            Dictionary<string, object> error;
            IntPtr hwnd = ModalOrSelf(parent);
            Shot shot = CaptureShot(hwnd, "after picture", out error);
            if (shot == null) return new AfterImage { Result = error };
            bool animating = false;
            try
            {
                // Two captures AfterSettlePollMs apart that differ by no more than small regions = done painting.
                PixelFrame prev = Downsample(shot.Raw);
                for (;;)
                {
                    Thread.Sleep(AfterSettlePollMs);
                    IntPtr now = ModalOrSelf(parent); // a dialog can open (or close) while the window settles
                    bool switched = now != hwnd;
                    Shot next = CaptureShot(now, "after picture", out error);
                    if (next == null)
                    {
                        if (!switched) break; // closed or hung meanwhile: the frame in hand is the last good one
                        if (sw.ElapsedMilliseconds >= AfterSettleMaxMs) return new AfterImage { Result = error };
                        continue; // a dialog that has not drawn itself yet
                    }
                    hwnd = now;
                    shot.Dispose();
                    shot = next;
                    PixelFrame cur = Downsample(shot.Raw);
                    if (!switched && !DiffFrames(prev, cur, null).Large) break;
                    if (sw.ElapsedMilliseconds >= AfterSettleMaxMs) { animating = true; break; }
                    prev = cur;
                }
                ScreenshotMeta last;
                var meta = shot.MetaFor(ScreenshotByHwnd.TryGetValue(hwnd.ToInt64(), out last) ? last.MaxDim : AfterImageDim);
                var image = new Dictionary<string, object>
                {
                    { "ok", true }, { "width", shot.Scaled(shot.Width, meta) }, { "height", shot.Scaled(shot.Height, meta) },
                    { "scale", Math.Round(meta.Scale, 4) }
                };
                if (hwnd != parent) { image["dialog_hwnd"] = hwnd.ToInt64(); image["title"] = TitleOf(hwnd); }
                if (animating) image["still_changing"] = true;
                // Same size asked for, so only a resized window changes the scale: older coordinates would now miss.
                if (last != null && Math.Abs(last.Scale - meta.Scale) > 1e-6)
                    image["scale_changed"] = "the window was resized: coordinates from earlier pictures are no longer valid";
                Bitmap bmp = shot.Render(meta, InterpolationMode.Bilinear);
                try { image["base64"] = Convert.ToBase64String(JpegBytes(bmp, AfterImageQuality)); }
                finally { if (!ReferenceEquals(bmp, shot.Raw)) bmp.Dispose(); }
                AddT(image, "image", sw.Elapsed.TotalMilliseconds);
                return new AfterImage { Hwnd = hwnd.ToInt64(), Meta = meta, Result = image };
            }
            finally { shot.Dispose(); }
        }

        private static byte[] JpegBytes(Bitmap bmp, long quality)
        {
            ImageCodecInfo codec = null;
            foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.FormatID == ImageFormat.Jpeg.Guid) codec = c;
            using (var ms = new MemoryStream())
            using (var ep = new EncoderParameters(1))
            {
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                bmp.Save(ms, codec, ep);
                return ms.ToArray();
            }
        }

        // Command thread: the coordinate frame changes only when the picture is really delivered.
        private static Dictionary<string, object> FinishAfterImage(Task<AfterImage> task)
        {
            if (!task.Wait(AfterImageWaitMs)) return ErrCode("capture_timeout", "the window did not draw itself within " + AfterImageWaitMs + "ms");
            var shot = task.Result;
            if (shot.Meta != null) ScreenshotByHwnd[shot.Hwnd] = shot.Meta;
            return shot.Result;
        }

        private static Dictionary<string, object> TreeWithAfterImage(Dictionary<string, object> p)
        {
            var task = StartAfterImage(p);
            var tree = HandleGetTree(p);
            var waitSw = Stopwatch.StartNew();
            var image = FinishAfterImage(task);
            AddT(tree, "image_wait", waitSw.Elapsed.TotalMilliseconds);
            object t, ms;
            if (image.TryGetValue("_t", out t))
            {
                image.Remove("_t");
                if (((Dictionary<string, object>)t).TryGetValue("image", out ms)) AddT(tree, "image", Convert.ToDouble(ms));
            }
            tree["image"] = image;
            return tree;
        }

        // The size PrintWindow drew at: the physical window size when it is smaller than the bitmap and everything
        // right of and below it is still untouched black (live-swarm: 840x600 drawn into a 1050x750 frame).
        private static void PrintedSize(IntPtr hwnd, Bitmap raw, ref int srcW, ref int srcH)
        {
            Native.RECT phys;
            if (!Native.GetPhysicalWindowRect(hwnd, out phys)) return;
            int pw = phys.Right - phys.Left, ph = phys.Bottom - phys.Top;
            if (pw <= 0 || ph <= 0 || pw > raw.Width || ph > raw.Height || (pw == raw.Width && ph == raw.Height)) return;
            if (!UntouchedBeyond(raw, pw, ph)) return;
            srcW = pw;
            srcH = ph;
        }

        // Pure for --selftest: the strip right of x=pw and the strip below y=ph are still zero (never drawn), sampled
        // along two full columns and two full rows of each strip.
        internal static bool UntouchedBeyond(Bitmap raw, int pw, int ph)
        {
            int W = raw.Width, H = raw.Height;
            Func<int, int, bool> lit = (x, y) => (raw.GetPixel(x, y).ToArgb() & 0xFFFFFF) != 0;
            if (pw < W)
                foreach (int x in new[] { pw + (W - pw) / 2, W - 1 })
                    for (int y = 0; y < H; y += 2) if (lit(x, y)) return false;
            if (ph < H)
                foreach (int y in new[] { ph + (H - ph) / 2, H - 1 })
                    for (int x = 0; x < W; x += 2) if (lit(x, y)) return false;
            return true;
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
            // Swarm plan step 5: every agent's own cursor overlay (untitled; matched by class).
            var cls = new StringBuilder(64);
            Native.GetClassName(hwnd, cls, cls.Capacity);
            if (string.Equals(cls.ToString(), AgentCursor.ClassName, StringComparison.Ordinal)) return true;
            var sb = new StringBuilder(128);
            Native.GetWindowText(hwnd, sb, sb.Capacity);
            string title = sb.ToString();
            return title.StartsWith("Cua.AgentCursorOverlay", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(title, "NVIDIA GeForce Overlay", StringComparison.OrdinalIgnoreCase);
        }

        // Desktop pixels at `bounds` are provably this window's (and real-mouse input lands on it) only when it is a
        // visible top-level window, fully on ONE monitor (any monitor), and no visible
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

            // The agent monitor is only where windows are parked, never a limit: a window on any monitor qualifies.
            MonitorDesc here = MonitorOfRect(bounds);
            g.Monitor = here;
            if (here == null || !RectContains(here.Bounds, bounds))
            {
                g.Code = "off_monitor";
                g.Reason = "target is not fully on one monitor" + (here != null ? " (it crosses the edge of " + here.Device + ")" : "");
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
            int w =Math.Min(vis.Right - vis.Left, work.Right - work.Left);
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

    // Swarm plan step 5 (#4): this agent's labelled cursor overlay. An untitled, click-through, never-activated,
    // capture-excluded layered window on its own thread with its own message loop, started on first use. Acts post the
    // latest point (non-blocking: two interlocked writes and at most one PostMessage); the thread moves the marker at
    // most 60 times a second and fades it out after 3 s idle. Only agent workers (with a label) draw anything.
    internal static class AgentCursor
    {
        public const string ClassName = "FastWinCUA.AgentCursor";
        // Same colours as lib/agent-registry.mjs AGENT_COLORS, by label number.
        private static readonly int[] Colors = { 0xE5484D, 0x3E63DD, 0x30A46C, 0xF76B15, 0x8E4EC6, 0x12A594 };

        private const uint WM_DESTROY = 0x0002, WM_CLOSE = 0x0010, WM_MOUSEACTIVATE = 0x0021, WM_NCHITTEST = 0x0084,
            WM_TIMER = 0x0113, WM_DPICHANGED = 0x02E0, WM_APP_POINT = 0x8001;
        private const int WS_EX_LAYERED = 0x00080000, WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOOLWINDOW = 0x00000080;
        private const uint WS_POPUP = 0x80000000, WDA_EXCLUDEFROMCAPTURE = 0x11, ULW_ALPHA = 2;
        private const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_NOACTIVATE = 0x10;
        private const int SW_HIDE = 0, SW_SHOWNOACTIVATE = 4, MA_NOACTIVATE = 3, HTTRANSPARENT = -1;
        private const int MoveTimer = 1, IdleTimer = 2, FadeTimer = 3;
        private const int MinMoveMs = 16, IdleMs = 3000, FadeStepMs = 30, FadeStep = 40;

        private delegate IntPtr WndProcFn(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WNDCLASSEX
        {
            public int cbSize;
            public uint style;
            public WndProcFn lpfnWndProc;
            public int cbClsExtra, cbWndExtra;
            public IntPtr hInstance, hIcon, hCursor, hbrBackground;
            public string lpszMenuName, lpszClassName;
            public IntPtr hIconSm;
        }
        [StructLayout(LayoutKind.Sequential)] private struct SIZE { public int cx, cy; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        private struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public int biSize, biWidth, biHeight;
            public short biPlanes, biBitCount;
            public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant;
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateWindowEx(int exStyle, string cls, string title, uint style, int x, int y, int w, int h,
            IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
        [DllImport("user32.dll")] private static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] private static extern int GetMessage(out Native.MSG msg, IntPtr hwnd, uint first, uint last);
        [DllImport("user32.dll")] private static extern bool TranslateMessage(ref Native.MSG msg);
        [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref Native.MSG msg);
        [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern void PostQuitMessage(int code);
        [DllImport("user32.dll")] private static extern UIntPtr SetTimer(IntPtr hwnd, UIntPtr id, uint ms, IntPtr proc);
        [DllImport("user32.dll")] private static extern bool KillTimer(IntPtr hwnd, UIntPtr id);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref Native.POINT dst, ref SIZE size, IntPtr hdcSrc,
            ref Native.POINT src, int key, ref BLENDFUNCTION blend, uint flags);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, IntPtr dst, IntPtr size, IntPtr hdcSrc,
            IntPtr src, int key, ref BLENDFUNCTION blend, uint flags);
        [DllImport("user32.dll")] private static extern IntPtr MonitorFromPoint(Native.POINT pt, uint flags);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFOHEADER bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);
        [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

        private static volatile bool _enabled;
        private static string _label = "";
        private static int _rgb;
        private static long _point;            // latest point, packed (x << 32) | (uint)y
        private static long _seq;              // bumped after each _point write
        private static int _started, _wake;    // thread started; a WM_APP_POINT is already queued
        private static IntPtr _hwnd;           // read with Volatile semantics via Interlocked
        private static Thread _thread;
        private static WndProcFn _proc;        // static: never collected while the class is registered
        private static readonly ManualResetEvent Ready = new ManualResetEvent(false);
        public static string OffReason;

        // Overlay thread only.
        private static readonly Stopwatch Clock = Stopwatch.StartNew();
        private static long _appliedSeq, _lastMoveMs = -1000;
        private static bool _moveTimerOn, _shown;
        private static int _alpha;
        private static uint _dpi;
        private static int _w, _h, _hot;
        private static IntPtr _memDc, _dib, _oldBmp;

        public static bool Enabled { get { return _enabled; } }
        public static IntPtr Hwnd { get { return Interlocked.CompareExchange(ref _hwnd, IntPtr.Zero, IntPtr.Zero); } }

        // Config: FASTWINCUA_CURSOR_OVERLAY (lib/agent-display.mjs cursor_overlay, default on) and an agent label.
        public static void Configure(string label)
        {
            string env = (Environment.GetEnvironmentVariable("FASTWINCUA_CURSOR_OVERLAY") ?? "").Trim();
            ConfigureFor(label, !Regex.IsMatch(env, "^(0|false|off|no|none)$", RegexOptions.IgnoreCase));
        }

        internal static void ConfigureFor(string label, bool on)
        {
            var m = Regex.Match(label ?? "", @"^A([1-9][0-9]?)$");
            if (!on || !m.Success) { _enabled = false; return; }
            _label = label;
            _rgb = Colors[(int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) - 1) % Colors.Length];
            _enabled = true;
        }

        // Latest point wins. Never blocks: the first call starts the thread, later calls only post a wake-up.
        public static void Post(int x, int y)
        {
            if (!_enabled) return;
            Interlocked.Exchange(ref _point, ((long)x << 32) | (uint)y);
            Interlocked.Increment(ref _seq);
            EnsureStarted();
            if (Interlocked.Exchange(ref _wake, 1) == 0)
            {
                IntPtr h = Hwnd;
                if (h != IntPtr.Zero) Native.PostMessage(h, WM_APP_POINT, IntPtr.Zero, IntPtr.Zero);
            }
        }

        public static void Post(Native.POINT pt) { Post(pt.X, pt.Y); }

        // A point in physical screen px (the isolated browser's DIPs on a 100% agent monitor) -> this process's
        // coordinate space (the worker is system-DPI-aware, so a monitor at another scale is virtualized).
        public static void PostPhysical(int x, int y)
        {
            if (!_enabled) return;
            var pt = PhysicalToProcess(new Native.POINT { X = x, Y = y });
            Post(pt.X, pt.Y);
        }

        // Maps through the monitor's rect as seen per-monitor-aware (physical) and with this thread's own awareness.
        internal static Native.POINT PhysicalToProcess(Native.POINT pt)
        {
            try
            {
                IntPtr old = SetThreadDpiAwarenessContext(new IntPtr(-4)); // PER_MONITOR_AWARE_V2
                if (old == IntPtr.Zero) return pt;
                IntPtr mon;
                var phys = new Native.MONITORINFOEX { Size = Marshal.SizeOf(typeof(Native.MONITORINFOEX)) };
                bool okPhys;
                try
                {
                    mon = MonitorFromPoint(pt, Native.MONITOR_DEFAULTTONEAREST);
                    okPhys = mon != IntPtr.Zero && Native.GetMonitorInfo(mon, ref phys);
                }
                finally { SetThreadDpiAwarenessContext(old); }
                var mine = new Native.MONITORINFOEX { Size = Marshal.SizeOf(typeof(Native.MONITORINFOEX)) };
                if (!okPhys || !Native.GetMonitorInfo(mon, ref mine)) return pt;
                int pw = phys.Monitor.Right - phys.Monitor.Left, ph = phys.Monitor.Bottom - phys.Monitor.Top;
                if (pw <= 0 || ph <= 0) return pt;
                double sx = (double)(mine.Monitor.Right - mine.Monitor.Left) / pw, sy = (double)(mine.Monitor.Bottom - mine.Monitor.Top) / ph;
                return new Native.POINT
                {
                    X = mine.Monitor.Left + (int)Math.Round((pt.X - phys.Monitor.Left) * sx),
                    Y = mine.Monitor.Top + (int)Math.Round((pt.Y - phys.Monitor.Top) * sy)
                };
            }
            catch (EntryPointNotFoundException) { return pt; }
        }

        // Centre of a rect the act already has (a UIA cached rect); empty = no move.
        public static void PostRect(Rect r)
        {
            if (!_enabled || r.IsEmpty || double.IsInfinity(r.Width) || r.Width <= 0 || r.Height <= 0) return;
            Post((int)(r.Left + r.Width / 2), (int)(r.Top + r.Height / 2));
        }

        internal static void EnsureStarted()
        {
            if (_started != 0 || Interlocked.CompareExchange(ref _started, 1, 0) != 0) return;
            var t = new Thread(Run) { IsBackground = true, Name = "agent-cursor" };
            t.SetApartmentState(ApartmentState.STA);
            _thread = t;
            t.Start();
        }

        // Waits (bounded) for the window; for --selftest.
        internal static IntPtr WaitWindow(int ms)
        {
            Ready.WaitOne(ms);
            return Hwnd;
        }

        public static void Shutdown()
        {
            IntPtr h = Hwnd;
            if (h != IntPtr.Zero) Native.PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            var t = _thread;
            if (t != null) t.Join(500);
        }

        private static void TurnOff(string why)
        {
            _enabled = false;
            OffReason = why;
            try { Console.Error.WriteLine("fastwincua: cursor overlay off: " + why); } catch { }
        }

        private static void Run()
        {
            try
            {
                // The window shares the worker's DPI awareness (measured: system-aware on this PC), so act points need
                // no conversion; web points arrive as physical px and are converted on the way in (PostPhysical).
                IntPtr inst = GetModuleHandle(null);
                if (_proc == null) _proc = WndProc;
                var wc = new WNDCLASSEX { cbSize = Marshal.SizeOf(typeof(WNDCLASSEX)), lpfnWndProc = _proc, hInstance = inst, lpszClassName = ClassName };
                RegisterClassEx(ref wc); // 0 = already registered by an earlier start in this process: still usable
                IntPtr h = CreateWindowEx(WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | Native.WS_EX_TOPMOST,
                    ClassName, null, WS_POPUP, 0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, inst, IntPtr.Zero);
                if (h == IntPtr.Zero) { TurnOff("CreateWindowEx failed (Win32 error " + Marshal.GetLastWin32Error() + ")"); return; }
                if (!SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE))
                {
                    int err = Marshal.GetLastWin32Error();
                    DestroyWindow(h);
                    TurnOff("SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed (Win32 error " + err +
                        "), so the marker would show in screenshots and effect checks");
                    return;
                }
                Interlocked.Exchange(ref _hwnd, h);
                Ready.Set();
                Interlocked.Exchange(ref _wake, 0);
                OnPoint(h); // a point posted before the window existed
                Native.MSG msg;
                while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessage(ref msg);
                }
            }
            catch (Exception ex) { TurnOff("overlay thread failed: " + ex.Message); }
            finally
            {
                Interlocked.Exchange(ref _hwnd, IntPtr.Zero);
                FreeBitmap();
                Ready.Set();
            }
        }

        private static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l)
        {
            try
            {
                switch (msg)
                {
                    case WM_APP_POINT: Interlocked.Exchange(ref _wake, 0); OnPoint(hwnd); return IntPtr.Zero;
                    case WM_TIMER: OnTimer(hwnd, (int)w.ToInt64()); return IntPtr.Zero;
                    case WM_MOUSEACTIVATE: return new IntPtr(MA_NOACTIVATE);
                    case WM_NCHITTEST: return new IntPtr(HTTRANSPARENT);
                    case WM_DPICHANGED: return IntPtr.Zero; // keep our size; the next move re-renders for the new DPI
                    case WM_CLOSE: DestroyWindow(hwnd); return IntPtr.Zero;
                    case WM_DESTROY: PostQuitMessage(0); return IntPtr.Zero;
                }
            }
            catch { }
            return DefWindowProc(hwnd, msg, w, l);
        }

        // Coalesce to at most one move per MinMoveMs; a pending timer applies whatever point is latest by then.
        private static void OnPoint(IntPtr hwnd)
        {
            if (_moveTimerOn || Interlocked.Read(ref _seq) == _appliedSeq) return;
            long wait = MinMoveMs - (Clock.ElapsedMilliseconds - _lastMoveMs);
            if (wait > 0)
            {
                _moveTimerOn = true;
                SetTimer(hwnd, (UIntPtr)MoveTimer, (uint)wait, IntPtr.Zero);
                return;
            }
            ApplyLatest(hwnd);
        }

        private static void OnTimer(IntPtr hwnd, int id)
        {
            if (id == MoveTimer)
            {
                KillTimer(hwnd, (UIntPtr)MoveTimer);
                _moveTimerOn = false;
                ApplyLatest(hwnd);
            }
            else if (id == IdleTimer)
            {
                KillTimer(hwnd, (UIntPtr)IdleTimer);
                SetTimer(hwnd, (UIntPtr)FadeTimer, FadeStepMs, IntPtr.Zero);
            }
            else if (id == FadeTimer)
            {
                _alpha = Math.Max(0, _alpha - FadeStep);
                if (_alpha == 0)
                {
                    KillTimer(hwnd, (UIntPtr)FadeTimer);
                    ShowWindow(hwnd, SW_HIDE);
                    _shown = false;
                    return;
                }
                var blend = Blend(_alpha);
                UpdateLayeredWindow(hwnd, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref blend, ULW_ALPHA);
            }
        }

        private static BLENDFUNCTION Blend(int alpha)
        {
            return new BLENDFUNCTION { BlendOp = 0, BlendFlags = 0, SourceConstantAlpha = (byte)alpha, AlphaFormat = 1 }; // AC_SRC_OVER, AC_SRC_ALPHA
        }

        private static void ApplyLatest(IntPtr hwnd)
        {
            long seq = Interlocked.Read(ref _seq);
            if (seq == _appliedSeq) return;
            _appliedSeq = seq;
            long v = Interlocked.Read(ref _point);
            var pt = new Native.POINT { X = (int)(v >> 32), Y = unchecked((int)(v & 0xFFFFFFFFL)) };
            _lastMoveMs = Clock.ElapsedMilliseconds;
            uint dpi = DpiAt(pt);
            if (_memDc == IntPtr.Zero || dpi != _dpi) Render(dpi);
            if (_memDc == IntPtr.Zero) return;
            KillTimer(hwnd, (UIntPtr)FadeTimer);
            _alpha = 255;
            var blend = Blend(_alpha);
            var dst = new Native.POINT { X = pt.X - _hot, Y = pt.Y - _hot };
            var size = new SIZE { cx = _w, cy = _h };
            var src = new Native.POINT();
            IntPtr screen = Native.GetDC(IntPtr.Zero);
            try { UpdateLayeredWindow(hwnd, screen, ref dst, ref size, _memDc, ref src, 0, ref blend, ULW_ALPHA); }
            finally { Native.ReleaseDC(IntPtr.Zero, screen); }
            if (!_shown)
            {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                Native.SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE); // HWND_TOPMOST
                _shown = true;
            }
            SetTimer(hwnd, (UIntPtr)IdleTimer, IdleMs, IntPtr.Zero); // same id: restarts the idle clock
        }

        private static uint DpiAt(Native.POINT pt)
        {
            try
            {
                uint dx, dy;
                IntPtr mon = MonitorFromPoint(pt, Native.MONITOR_DEFAULTTONEAREST);
                if (mon != IntPtr.Zero && Native.GetDpiForMonitor(mon, 0, out dx, out dy) == 0 && dx >= 48) return dx;
            }
            catch { }
            return 96;
        }

        private static void FreeBitmap()
        {
            if (_memDc != IntPtr.Zero)
            {
                if (_oldBmp != IntPtr.Zero) SelectObject(_memDc, _oldBmp);
                DeleteDC(_memDc);
            }
            if (_dib != IntPtr.Zero) DeleteObject(_dib);
            _memDc = _dib = _oldBmp = IntPtr.Zero;
        }

        // Arrow (tip = hotspot) plus a label pill, in the agent's colour with a white edge; premultiplied BGRA.
        private static void Render(uint dpi)
        {
            FreeBitmap();
            float k = dpi / 96f, m = 2f * k;
            var color = System.Drawing.Color.FromArgb(255, (_rgb >> 16) & 0xFF, (_rgb >> 8) & 0xFF, _rgb & 0xFF);
            float[] ax = { 0f, 0f, 4.6f, 7.6f, 10.6f, 7.7f, 13.8f };
            float[] ay = { 0f, 19.5f, 15f, 21.8f, 20.5f, 13.8f, 13.8f };
            var arrow = new System.Drawing.PointF[ax.Length];
            for (int i = 0; i < ax.Length; i++) arrow[i] = new System.Drawing.PointF(m + ax[i] * k, m + ay[i] * k);
            using (var font = new System.Drawing.Font("Segoe UI", 12f * k, System.Drawing.FontStyle.Bold, System.Drawing.GraphicsUnit.Pixel))
            {
                System.Drawing.SizeF ts;
                using (var tmp = new System.Drawing.Bitmap(1, 1))
                using (var tg = System.Drawing.Graphics.FromImage(tmp))
                    ts = tg.MeasureString(_label, font, System.Drawing.PointF.Empty, System.Drawing.StringFormat.GenericTypographic);
                float px = m + 12f * k, py = m + 16f * k, padX = 4f * k, padY = 2f * k;
                float pw = ts.Width + 2 * padX, ph = ts.Height + 2 * padY;
                int w = (int)Math.Ceiling(px + pw + m), h = (int)Math.Ceiling(Math.Max(py + ph, m + 22f * k) + m);
                using (var bmp = new System.Drawing.Bitmap(w, h, PixelFormat.Format32bppPArgb))
                {
                    using (var g = System.Drawing.Graphics.FromImage(bmp))
                    using (var fill = new System.Drawing.SolidBrush(color))
                    using (var edge = new System.Drawing.Pen(System.Drawing.Color.White, 1.5f * k) { LineJoin = LineJoin.Round })
                    using (var path = new GraphicsPath())
                    using (var pill = new GraphicsPath())
                    {
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
                        g.Clear(System.Drawing.Color.Transparent);
                        path.AddPolygon(arrow);
                        g.FillPath(fill, path);
                        g.DrawPath(edge, path);
                        pill.AddArc(px, py, ph, ph, 90, 180);
                        pill.AddArc(px + pw - ph, py, ph, ph, 270, 180);
                        pill.CloseFigure();
                        g.FillPath(fill, pill);
                        g.DrawPath(edge, pill);
                        g.DrawString(_label, font, System.Drawing.Brushes.White, px + padX, py + padY, System.Drawing.StringFormat.GenericTypographic);
                    }
                    var bi = new BITMAPINFOHEADER { biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER)), biWidth = w, biHeight = -h, biPlanes = 1, biBitCount = 32 };
                    IntPtr screen = Native.GetDC(IntPtr.Zero);
                    try { _memDc = CreateCompatibleDC(screen); }
                    finally { Native.ReleaseDC(IntPtr.Zero, screen); }
                    IntPtr bits;
                    _dib = CreateDIBSection(_memDc, ref bi, 0, out bits, IntPtr.Zero, 0);
                    if (_dib == IntPtr.Zero || bits == IntPtr.Zero) { FreeBitmap(); return; }
                    _oldBmp = SelectObject(_memDc, _dib);
                    var data = bmp.LockBits(new System.Drawing.Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
                    try
                    {
                        var row = new byte[w * 4];
                        for (int y = 0; y < h; y++)
                        {
                            Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, row.Length);
                            Marshal.Copy(row, 0, IntPtr.Add(bits, y * w * 4), row.Length);
                        }
                    }
                    finally { bmp.UnlockBits(data); }
                    _w = w;
                    _h = h;
                    _hot = (int)Math.Round(m);
                    _dpi = dpi;
                }
            }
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
