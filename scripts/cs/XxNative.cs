// 星弦 · XxNative：Win32 P/Invoke、DPI、窗口枚举、剪贴板、进程辅助
// 以 C# 5 语法编写（Windows PowerShell 5.1 的 Add-Type 编译器约束）。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Xx
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
        public int Width { get { return Right - Left; } }
        public int Height { get { return Bottom - Top; } }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT
    {
        public int X;
        public int Y;
        public POINT(int x, int y) { X = x; Y = y; }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    public sealed class MonitorInfo
    {
        public int Index;
        public string Device;
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
        public int WorkLeft;
        public int WorkTop;
        public int WorkRight;
        public int WorkBottom;
        public bool Primary;
        public uint DpiX;
        public uint DpiY;
        public int Width { get { return Right - Left; } }
        public int Height { get { return Bottom - Top; } }
    }

    public sealed class WindowInfo
    {
        public long Hwnd;
        public string Title;
        public string ClassName;
        public uint Pid;
        public string ProcessName;
        public string ProcessPath;
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
        public int Width;
        public int Height;
        public bool Visible;
        public bool Minimized;
        public bool Maximized;
        public bool Foreground;
        public bool Responding;
        public bool HasOwner;
        public string ExeTitle;
    }

    public static class Native
    {
        // 进程名缓存：BuildTree 每个节点都会调用 GetProcessName；同 pid 在短时间内重复查询直接命中，
        // 避免每节点 OpenProcess + QueryFullProcessImageName 的跨进程开销。带 TTL 防止 pid 复用造成陈旧名称。
        private sealed class ProcessNameEntry
        {
            public string Name;
            public int AtMs;
            public ulong CreationTime;
        }
        private static readonly object ProcessNameLock = new object();
        private static readonly Dictionary<uint, ProcessNameEntry> ProcessNameCache = new Dictionary<uint, ProcessNameEntry>();
        // 短 TTL + 进程创建时间双重校验：pid 被系统复用后创建时间不同，缓存不会返回旧进程名。
        private const int ProcessNameCacheTtlMs = 1000;
        private const int ProcessNameCacheLimit = 4096;

        public const int SW_HIDE = 0;
        public const int SW_SHOWNORMAL = 1;
        public const int SW_SHOWMINIMIZED = 2;
        public const int SW_SHOWMAXIMIZED = 3;
        public const int SW_SHOWNOACTIVATE = 4;
        public const int SW_SHOW = 5;
        public const int SW_MINIMIZE = 6;
        public const int SW_RESTORE = 9;

        public const int GWL_EXSTYLE = unchecked((int)0xFFFFFFEC);
        public const int GWL_STYLE = unchecked((int)0xFFFFFFF0);
        public const uint WS_EX_TOOLWINDOW = 0x00000080;
        public const uint WS_EX_NOACTIVATE = 0x08000000;
        public const int GW_OWNER = 4;
        public const uint GA_ROOT = 2;
        public const uint GA_ROOTOWNER = 3;

        public const uint WM_CLOSE = 0x0010;
        public const uint WM_QUIT = 0x0012;
        public const uint WM_KEYDOWN = 0x0100;
        public const uint WM_KEYUP = 0x0101;
        public const uint WM_CHAR = 0x0102;
        public const uint WM_MOUSEMOVE = 0x0200;
        public const uint WM_LBUTTONDOWN = 0x0201;
        public const uint WM_LBUTTONUP = 0x0202;
        public const uint WM_LBUTTONDBLCLK = 0x0203;
        public const uint WM_RBUTTONDOWN = 0x0204;
        public const uint WM_RBUTTONUP = 0x0205;
        public const uint WM_RBUTTONDBLCLK = 0x0206;
        public const uint WM_MBUTTONDOWN = 0x0207;
        public const uint WM_MBUTTONUP = 0x0208;
        public const uint WM_MBUTTONDBLCLK = 0x0209;
        public const uint WM_MOUSEWHEEL = 0x020A;
        public const uint WM_MOUSEHWHEEL = 0x020E;
        public const uint WM_SETTEXT = 0x000C;
        public const uint SMTO_ABORTIFHUNG = 0x0002;
        public const uint SMTO_BLOCK = 0x0001;

        public const int CF_UNICODETEXT = 13;
        public const uint GMEM_MOVEABLE = 0x0002;

        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

        public const int VK_SHIFT = 0x10;
        public const int VK_CONTROL = 0x11;
        public const int VK_MENU = 0x12;
        public const int VK_LWIN = 0x5B;
        public const int VK_RWIN = 0x5C;
        public const int VK_ESCAPE = 0x1B;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32.dll")]
        public static extern uint GetDpiForSystem();
        [DllImport("shcore.dll")]
        public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")]
        public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out uint pvAttribute, int cbAttribute);
        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsWindowEnabled(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsZoomed(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        public static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")]
        public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
        [DllImport("user32.dll")]
        public static extern IntPtr WindowFromPoint(POINT Point);
        [DllImport("user32.dll")]
        public static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint uFlags);
        [DllImport("user32.dll")]
        public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
        [DllImport("user32.dll")]
        public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT lpPoint);
        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int X, int Y);
        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")]
        public static extern uint MapVirtualKey(uint uCode, uint uMapType);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool OpenClipboard(IntPtr hWndNewOwner);
        [DllImport("user32.dll")]
        public static extern bool CloseClipboard();
        [DllImport("user32.dll")]
        public static extern bool EmptyClipboard();
        [DllImport("user32.dll")]
        public static extern IntPtr GetClipboardData(uint uFormat);
        [DllImport("user32.dll")]
        public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
        [DllImport("user32.dll")]
        public static extern bool IsClipboardFormatAvailable(uint format);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GlobalLock(IntPtr hMem);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GlobalUnlock(IntPtr hMem);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GlobalFree(IntPtr hMem);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME creation, out FILETIME exit, out FILETIME kernel, out FILETIME user);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentProcessId();
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
        [DllImport("user32.dll")]
        public static extern bool InvalidateRect(IntPtr hWnd, IntPtr lpRect, bool bErase);
        [DllImport("user32.dll")]
        public static extern bool UpdateWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern short VkKeyScan(char ch);
        [DllImport("user32.dll")]
        public static extern bool GetKeyboardState(byte[] lpKeyState);
        [DllImport("user32.dll")]
        public static extern bool SetKeyboardState(byte[] lpKeyState);
        [DllImport("user32.dll")]
        public static extern uint GetDoubleClickTime();

        public static IntPtr LongPtr(IntPtr hWnd, int index)
        {
            if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, index);
            return new IntPtr(GetWindowLong32(hWnd, index));
        }

        public static bool IsDpiAwareSet;

        public static string InitDpi()
        {
            if (IsDpiAwareSet) return "already";
            string how = "none";
            try
            {
                // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) how = "per-monitor-v2";
                else if (SetProcessDPIAware()) how = "system-aware-fallback";
            }
            catch (EntryPointNotFoundException)
            {
                try { if (SetProcessDPIAware()) how = "system-aware-fallback"; } catch { how = "unavailable"; }
            }
            catch (Exception)
            {
                try { if (SetProcessDPIAware()) how = "system-aware-fallback"; } catch { how = "unavailable"; }
            }
            IsDpiAwareSet = true;
            return how;
        }

        public static List<MonitorInfo> GetMonitors()
        {
            List<MonitorInfo> list = new List<MonitorInfo>();
            int index = 0;
            MonitorEnumProc proc = delegate(IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data)
            {
                MONITORINFOEX info = new MONITORINFOEX();
                info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                if (GetMonitorInfo(hMon, ref info))
                {
                    MonitorInfo m = new MonitorInfo();
                    m.Index = index++;
                    m.Device = info.szDevice;
                    m.Left = info.rcMonitor.Left;
                    m.Top = info.rcMonitor.Top;
                    m.Right = info.rcMonitor.Right;
                    m.Bottom = info.rcMonitor.Bottom;
                    m.WorkLeft = info.rcWork.Left;
                    m.WorkTop = info.rcWork.Top;
                    m.WorkRight = info.rcWork.Right;
                    m.WorkBottom = info.rcWork.Bottom;
                    m.Primary = (info.dwFlags & 1) == 1;
                    uint dx = 96, dy = 96;
                    try { if (GetDpiForMonitor(hMon, 0, out dx, out dy) != 0) { dx = 96; dy = 96; } } catch { dx = 96; dy = 96; }
                    m.DpiX = dx;
                    m.DpiY = dy;
                    list.Add(m);
                }
                return true;
            };
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, proc, IntPtr.Zero);
            return list;
        }

        public static string GetWindowTitle(IntPtr hWnd)
        {
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return "";
            StringBuilder sb = new StringBuilder(len + 2);
            GetWindowText(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static string GetWindowClass(IntPtr hWnd)
        {
            StringBuilder sb = new StringBuilder(256);
            GetClassName(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static string GetProcessPath(uint pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (h == IntPtr.Zero) return "";
            try
            {
                StringBuilder sb = new StringBuilder(1024);
                uint size = (uint)sb.Capacity;
                if (QueryFullProcessImageName(h, 0, sb, ref size)) return sb.ToString();
                return "";
            }
            catch { return ""; }
            finally { CloseHandle(h); }
        }

        private static ulong GetProcessCreationTime(uint pid)
        {
            if (pid == 0) return 0;
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return 0;
            try
            {
                FILETIME creation, exit, kernel, user;
                if (GetProcessTimes(h, out creation, out exit, out kernel, out user))
                    return ((ulong)creation.dwHighDateTime << 32) | (ulong)creation.dwLowDateTime;
                return 0;
            }
            catch { return 0; }
            finally { CloseHandle(h); }
        }

        public static string GetProcessName(uint pid)
        {
            if (pid == 0) return "";
            int now = Environment.TickCount;
            lock (ProcessNameLock)
            {
                ProcessNameEntry entry;
                if (ProcessNameCache.TryGetValue(pid, out entry) && entry != null)
                {
                    // 允许 TickCount 回绕：差值用无符号比较的简化版（超过 TTL 即过期）
                    int age = unchecked(now - entry.AtMs);
                    if (age >= 0 && age < ProcessNameCacheTtlMs)
                    {
                        ulong currentCreation = GetProcessCreationTime(pid);
                        if (currentCreation != 0 && entry.CreationTime != 0 && currentCreation == entry.CreationTime)
                            return entry.Name ?? "";
                    }
                }
            }
            string path = GetProcessPath(pid);
            string name = "";
            if (!string.IsNullOrEmpty(path))
            {
                try { name = System.IO.Path.GetFileName(path); } catch { name = path; }
            }
            ulong creationTime = GetProcessCreationTime(pid);
            lock (ProcessNameLock)
            {
                if (ProcessNameCache.Count >= ProcessNameCacheLimit) ProcessNameCache.Clear();
                ProcessNameEntry entry = new ProcessNameEntry();
                entry.Name = name;
                entry.AtMs = now;
                entry.CreationTime = creationTime;
                ProcessNameCache[pid] = entry;
            }
            return name;
        }

        public static RECT GetWindowBounds(IntPtr hWnd)
        {
            RECT r;
            try
            {
                if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) == 0
                    && r.Right > r.Left && r.Bottom > r.Top)
                {
                    return r;
                }
            }
            catch { }
            if (!GetWindowRect(hWnd, out r)) { r.Left = r.Top = r.Right = r.Bottom = 0; }
            return r;
        }

        public static WindowInfo DescribeWindow(IntPtr hWnd, IntPtr fg)
        {
            WindowInfo w = new WindowInfo();
            w.Hwnd = hWnd.ToInt64();
            w.Title = GetWindowTitle(hWnd);
            w.ClassName = GetWindowClass(hWnd);
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            w.Pid = pid;
            w.ProcessName = GetProcessName(pid);
            w.ProcessPath = GetProcessPath(pid);
            RECT r = GetWindowBounds(hWnd);
            w.Left = r.Left; w.Top = r.Top; w.Right = r.Right; w.Bottom = r.Bottom;
            w.Width = r.Right - r.Left; w.Height = r.Bottom - r.Top;
            w.Visible = IsWindowVisible(hWnd);
            w.Minimized = IsIconic(hWnd);
            w.Maximized = IsZoomed(hWnd);
            w.Foreground = hWnd == fg;
            w.HasOwner = GetWindow(hWnd, GW_OWNER) != IntPtr.Zero;
            IntPtr res;
            w.Responding = SendMessageTimeout(hWnd, 0, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 120, out res) != IntPtr.Zero;
            return w;
        }

        public static List<WindowInfo> ListWindows(bool includeHidden)
        {
            List<WindowInfo> result = new List<WindowInfo>();
            IntPtr fg = GetForegroundWindow();
            EnumWindowsProc proc = delegate(IntPtr hWnd, IntPtr lParam)
            {
                bool visible = IsWindowVisible(hWnd);
                if (!visible && !includeHidden) return true;
                string title = GetWindowTitle(hWnd);
                string cls = GetWindowClass(hWnd);
                if (string.IsNullOrEmpty(title) && !includeHidden) return true;
                if (string.IsNullOrEmpty(title) && string.IsNullOrEmpty(cls)) return true;
                // 跳过纯 shell 内部隐藏窗口（无标题且不可见）
                WindowInfo w = DescribeWindow(hWnd, fg);
                result.Add(w);
                return true;
            };
            EnumWindows(proc, IntPtr.Zero);
            return result;
        }

        public static IntPtr RootWindowAt(int x, int y)
        {
            POINT pt = new POINT(x, y);
            IntPtr h = WindowFromPoint(pt);
            if (h == IntPtr.Zero) return IntPtr.Zero;
            IntPtr root = GetAncestor(h, GA_ROOT);
            return root == IntPtr.Zero ? h : root;
        }

        public static IntPtr WindowAtDeep(int x, int y)
        {
            POINT pt = new POINT(x, y);
            return WindowFromPoint(pt);
        }

        public static bool IsForegroundWindow(IntPtr hwnd)
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == hwnd) return true;
            if (fg == IntPtr.Zero) return false;
            return GetAncestor(fg, GA_ROOT) == GetAncestor(hwnd, GA_ROOT) && GetAncestor(hwnd, GA_ROOT) != IntPtr.Zero;
        }

        public static string GetClipboardText()
        {
            for (int attempt = 0; attempt < 10; attempt++)
            {
                if (OpenClipboard(IntPtr.Zero))
                {
                    try
                    {
                        if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return "";
                        IntPtr h = GetClipboardData(CF_UNICODETEXT);
                        if (h == IntPtr.Zero) return "";
                        IntPtr p = GlobalLock(h);
                        if (p == IntPtr.Zero) return "";
                        try { return Marshal.PtrToStringUni(p) ?? ""; }
                        finally { GlobalUnlock(h); }
                    }
                    finally { CloseClipboard(); }
                }
                System.Threading.Thread.Sleep(15);
            }
            throw new InvalidOperationException("clipboard busy; could not open clipboard");
        }

        public static bool SetClipboardText(string text)
        {
            if (text == null) text = "";
            for (int attempt = 0; attempt < 10; attempt++)
            {
                if (OpenClipboard(IntPtr.Zero))
                {
                    try
                    {
                        EmptyClipboard();
                        byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
                        IntPtr hMem = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)(uint)bytes.Length);
                        if (hMem == IntPtr.Zero) return false;
                        IntPtr p = GlobalLock(hMem);
                        if (p == IntPtr.Zero) { GlobalFree(hMem); return false; }
                        try { Marshal.Copy(bytes, 0, p, bytes.Length); }
                        finally { GlobalUnlock(hMem); }
                        if (SetClipboardData(CF_UNICODETEXT, hMem) == IntPtr.Zero) { GlobalFree(hMem); return false; }
                        return true;
                    }
                    finally { CloseClipboard(); }
                }
                System.Threading.Thread.Sleep(15);
            }
            return false;
        }

        public static bool EmptyClipboardAll()
        {
            for (int attempt = 0; attempt < 10; attempt++)
            {
                if (OpenClipboard(IntPtr.Zero))
                {
                    try { return EmptyClipboard(); }
                    finally { CloseClipboard(); }
                }
                System.Threading.Thread.Sleep(15);
            }
            return false;
        }

        public static bool CloseWindowByHandle(IntPtr hwnd)
        {
            return PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        }

        public static bool ActivateWindow(IntPtr hwnd)
        {
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            else ShowWindow(hwnd, SW_SHOW);
            IntPtr fg = GetForegroundWindow();
            uint pid;
            uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out pid);
            uint targetPid;
            uint targetThread = GetWindowThreadProcessId(hwnd, out targetPid);
            uint me = GetCurrentThreadId();
            bool attached1 = false, attached2 = false;
            try
            {
                if (fgThread != 0 && fgThread != me) attached1 = AttachThreadInput(me, fgThread, true);
                if (targetThread != 0 && targetThread != me) attached2 = AttachThreadInput(me, targetThread, true);
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attached2) AttachThreadInput(me, targetThread, false);
                if (attached1) AttachThreadInput(me, fgThread, false);
            }
            return IsForegroundWindow(hwnd);
        }

        public static bool IsProcessElevated(uint pid)
        {
            try
            {
                Process p = Process.GetProcessById((int)pid);
                IntPtr h = OpenProcess(0x1000, false, pid);
                if (h == IntPtr.Zero) return false;
                CloseHandle(h);
                return false;
            }
            catch { return false; }
        }

        public static int VirtualScreenLeft() { return GetSystemMetrics(76); }
        public static int VirtualScreenTop() { return GetSystemMetrics(77); }
        public static int VirtualScreenWidth() { return GetSystemMetrics(78); }
        public static int VirtualScreenHeight() { return GetSystemMetrics(79); }
    }
}