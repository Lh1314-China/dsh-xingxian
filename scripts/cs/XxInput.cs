// 星弦 · XxInput：SendInput 物理输入、PostMessage 后台消息、急停监控与按键清扫
// C# 5 语法。

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace Xx
{
    public class EmergencyStopException : Exception
    {
        public EmergencyStopException(string message) : base(message) { }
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
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    public static class InputEngine
    {
        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        private static readonly object PressedLock = new object();
        private static readonly HashSet<int> PressedKeys = new HashSet<int>();
        private static readonly bool[] PressedButtons = new bool[3];
        private static volatile bool _stopRequested = false;
        private static volatile string _stopReason = "";
        private static long _stopAtTicks = 0;
        private static long _suppressEscUntilTicks = 0;
        private static volatile bool _armed = false;
        private static volatile bool _monitorRunning = false;
        private static Thread _monitor;
        private static int _failsafeCorner = 6;
        private static bool _failsafeEnabled = true;

        public static bool StopRequested { get { return _stopRequested; } }
        public static string StopReason { get { return _stopReason; } }
        public static long StopAtTicks { get { return _stopAtTicks; } }

        public static void ConfigureFailsafe(bool enabled, int cornerPx)
        {
            _failsafeEnabled = enabled;
            if (cornerPx >= 0 && cornerPx <= 64) _failsafeCorner = cornerPx;
        }

        public static void StartMonitor()
        {
            if (_monitorRunning) return;
            _monitorRunning = true;
            _monitor = new Thread(MonitorLoop);
            _monitor.IsBackground = true;
            _monitor.Name = "xx-failsafe";
            _monitor.Start();
        }

        public static void StopMonitor()
        {
            _monitorRunning = false;
            if (_monitor != null) { try { _monitor.Join(500); } catch { } }
        }

        private static void MonitorLoop()
        {
            while (_monitorRunning)
            {
                try
                {
                    if (_failsafeEnabled && !_stopRequested)
                    {
                        long now = DateTime.UtcNow.Ticks;
                        bool suppressed = now < _suppressEscUntilTicks;
                        if (_armed && !suppressed)
                        {
                            short esc = Native.GetAsyncKeyState(Native.VK_ESCAPE);
                            if ((esc & 0x8000) != 0)
                            {
                                TriggerStop("escape key held");
                            }
                        }
                        if (!_stopRequested && _armed && _failsafeCorner > 0)
                        {
                            POINT pt;
                            if (Native.GetCursorPos(out pt))
                            {
                                int vx = Native.VirtualScreenLeft();
                                int vy = Native.VirtualScreenTop();
                                if (pt.X >= vx && pt.X < vx + _failsafeCorner && pt.Y >= vy && pt.Y < vy + _failsafeCorner)
                                {
                                    TriggerStop("cursor in failsafe corner");
                                }
                            }
                        }
                    }
                }
                catch { }
                Thread.Sleep(25);
            }
        }

        public static void TriggerStop(string reason)
        {
            if (_stopRequested) return;
            _stopRequested = true;
            _stopReason = reason ?? "emergency stop";
            _stopAtTicks = DateTime.UtcNow.Ticks;
            ReleaseAllPressed();
        }

        public static void ResetStop()
        {
            _stopRequested = false;
            _stopReason = "";
            _stopAtTicks = 0;
        }

        public static void Arm()
        {
            _armed = true;
        }

        public static void Disarm()
        {
            _armed = false;
        }

        public static void SuppressEscapeFor(int ms)
        {
            _suppressEscUntilTicks = DateTime.UtcNow.Ticks + (long)ms * 10000L;
        }

        public static void CheckStop()
        {
            if (_stopRequested) throw new EmergencyStopException("emergency stop active: " + _stopReason + " (call reset or release_input before continuing)");
        }

        public static void ReleaseAllPressed()
        {
            List<int> keys;
            lock (PressedLock)
            {
                keys = new List<int>(PressedKeys);
                PressedKeys.Clear();
            }
            foreach (int vk in keys)
            {
                try { SendKeyRaw((ushort)vk, false, true); } catch { }
            }
            bool left, right, mid;
            lock (PressedLock)
            {
                left = PressedButtons[0]; right = PressedButtons[1]; mid = PressedButtons[2];
                PressedButtons[0] = PressedButtons[1] = PressedButtons[2] = false;
            }
            try
            {
                if (left) SendMouseButton(SelectButton("left", true));
                if (right) SendMouseButton(SelectButton("right", true));
                if (mid) SendMouseButton(SelectButton("middle", true));
            }
            catch { }
        }

        private static void SendMouseButton(uint flag)
        {
            try { SendInputs(new INPUT[] { MouseInput(flag, 0) }); } catch { }
        }

        private static uint SelectButton(string button, bool up)
        {
            if (button == "right") return up ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_RIGHTDOWN;
            if (button == "middle") return up ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_MIDDLEDOWN;
            return up ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_LEFTDOWN;
        }

        private static void SendInputs(INPUT[] inputs)
        {
            if (inputs == null || inputs.Length == 0) return;
            int size = Marshal.SizeOf(typeof(INPUT));
            uint sent = SendInput((uint)inputs.Length, inputs, size);
            if (sent != inputs.Length)
            {
                int err = Marshal.GetLastWin32Error();
                throw new InvalidOperationException("SendInput failed (sent " + sent + "/" + inputs.Length + ", win32 error " + err + ")");
            }
        }

        private static INPUT MouseInput(uint flags, uint data)
        {
            INPUT inp = new INPUT();
            inp.type = INPUT_MOUSE;
            inp.u.mi.dx = 0;
            inp.u.mi.dy = 0;
            inp.u.mi.mouseData = data;
            inp.u.mi.dwFlags = flags;
            inp.u.mi.time = 0;
            inp.u.mi.dwExtraInfo = IntPtr.Zero;
            return inp;
        }

        private static INPUT MouseMoveInput(int x, int y)
        {
            int vx = Native.VirtualScreenLeft();
            int vy = Native.VirtualScreenTop();
            int vw = Math.Max(2, Native.VirtualScreenWidth());
            int vh = Math.Max(2, Native.VirtualScreenHeight());
            int nx = (int)Math.Round((x - vx) * 65535.0 / (vw - 1));
            int ny = (int)Math.Round((y - vy) * 65535.0 / (vh - 1));
            nx = Math.Max(0, Math.Min(65535, nx));
            ny = Math.Max(0, Math.Min(65535, ny));
            INPUT inp = new INPUT();
            inp.type = INPUT_MOUSE;
            inp.u.mi.dx = nx;
            inp.u.mi.dy = ny;
            inp.u.mi.mouseData = 0;
            inp.u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            inp.u.mi.time = 0;
            inp.u.mi.dwExtraInfo = IntPtr.Zero;
            return inp;
        }

        public static void MoveTo(int x, int y)
        {
            CheckStop();
            SendInputs(new INPUT[] { MouseMoveInput(x, y) });
        }

        public static void ClickAt(int x, int y, string button, bool doubleClick, int holdMs)
        {
            CheckStop();
            MoveTo(x, y);
            Thread.Sleep(20);
            CheckStop();
            uint down = SelectButton(button, false);
            uint up = SelectButton(button, true);
            int count = doubleClick ? 2 : 1;
            for (int i = 0; i < count; i++)
            {
                CheckStop();
                SendInputs(new INPUT[] { MouseInput(down, 0) });
                Thread.Sleep(Math.Max(10, holdMs));
                SendInputs(new INPUT[] { MouseInput(up, 0) });
                if (i + 1 < count) Thread.Sleep(70);
            }
        }

        public static void DragPath(int x1, int y1, int x2, int y2, string button, int steps, int durationMs)
        {
            CheckStop();
            if (steps < 1) steps = 1;
            if (steps > 200) steps = 200;
            MoveTo(x1, y1);
            Thread.Sleep(25);
            CheckStop();
            uint down = SelectButton(button, false);
            uint up = SelectButton(button, true);
            int btnIndex = button == "right" ? 1 : button == "middle" ? 2 : 0;
            SendInputs(new INPUT[] { MouseInput(down, 0) });
            lock (PressedLock) { PressedButtons[btnIndex] = true; }
            try
            {
                int per = Math.Max(1, durationMs / steps);
                for (int i = 1; i <= steps; i++)
                {
                    CheckStop();
                    double t = (double)i / steps;
                    // 缓动（ease-in-out）使轨迹更自然
                    t = t < 0.5 ? 2 * t * t : 1 - Math.Pow(-2 * t + 2, 2) / 2;
                    int cx = (int)Math.Round(x1 + (x2 - x1) * t);
                    int cy = (int)Math.Round(y1 + (y2 - y1) * t);
                    SendInputs(new INPUT[] { MouseMoveInput(cx, cy) });
                    Thread.Sleep(per);
                }
            }
            finally
            {
                try { SendInputs(new INPUT[] { MouseInput(up, 0) }); } catch { }
                lock (PressedLock) { PressedButtons[btnIndex] = false; }
            }
        }

        public static void ScrollAt(int x, int y, int notchesDown, int notchesRight)
        {
            CheckStop();
            MoveTo(x, y);
            Thread.Sleep(20);
            if (notchesDown != 0)
            {
                int chunks = Math.Max(1, Math.Abs(notchesDown) / 3);
                int per = (int)Math.Round((double)notchesDown * 120 / chunks);
                for (int i = 0; i < chunks; i++)
                {
                    CheckStop();
                    uint data = unchecked((uint)per);
                    SendInputs(new INPUT[] { MouseInput(MOUSEEVENTF_WHEEL, data) });
                    Thread.Sleep(25);
                }
            }
            if (notchesRight != 0)
            {
                uint data = unchecked((uint)(notchesRight * 120));
                SendInputs(new INPUT[] { MouseInput(MOUSEEVENTF_HWHEEL, data) });
            }
        }

        private static bool IsExtendedKey(int vk)
        {
            if (vk >= 0x21 && vk <= 0x28) return true; // PgUp,PgDn,End,Home,Left,Up,Right,Down
            if (vk == 0x2D || vk == 0x2E) return true; // Insert, Delete
            if (vk == 0x90 || vk == 0x2C || vk == 0xA3 || vk == 0xA5) return true; // NumLock, PrintScreen, RCtrl, RAlt
            if (vk == 0x5B || vk == 0x5C || vk == 0x5D) return true; // Win, Apps
            if (vk == 0x6F || vk >= 0x24 && vk <= 0x28) return true;
            return false;
        }

        private static void SendKeyRaw(ushort vk, bool down, bool extended)
        {
            INPUT inp = new INPUT();
            inp.type = INPUT_KEYBOARD;
            inp.u.ki.wVk = vk;
            inp.u.ki.wScan = (ushort)Native.MapVirtualKey(vk, 0);
            uint flags = extended ? KEYEVENTF_EXTENDEDKEY : 0;
            if (!down) flags |= KEYEVENTF_KEYUP;
            inp.u.ki.dwFlags = flags;
            inp.u.ki.time = 0;
            inp.u.ki.dwExtraInfo = IntPtr.Zero;
            SendInputs(new INPUT[] { inp });
        }

        public static void KeyDown(ushort vk)
        {
            CheckStop();
            lock (PressedLock) { PressedKeys.Add(vk); }
            SendKeyRaw(vk, true, IsExtendedKey(vk));
        }

        public static void KeyUp(ushort vk)
        {
            lock (PressedLock) { PressedKeys.Remove(vk); }
            SendKeyRaw(vk, false, IsExtendedKey(vk));
        }

        public static void PressChord(ushort[] vks, int holdMs)
        {
            List<ushort> pressed = new List<ushort>();
            try
            {
                for (int i = 0; i < vks.Length - 1; i++)
                {
                    CheckStop();
                    KeyDown(vks[i]);
                    pressed.Add(vks[i]);
                    Thread.Sleep(12);
                }
                if (vks.Length > 0)
                {
                    ushort last = vks[vks.Length - 1];
                    CheckStop();
                    KeyDown(last);
                    pressed.Add(last);
                    Thread.Sleep(Math.Max(10, holdMs));
                }
            }
            finally
            {
                for (int i = pressed.Count - 1; i >= 0; i--)
                {
                    try { KeyUp(pressed[i]); } catch { }
                }
            }
        }

        public static void SendUnicodeText(string text, int intervalMs)
        {
            foreach (char c in text)
            {
                CheckStop();
                if (c == '\r') continue;
                if (c == '\n')
                {
                    PressChord(new ushort[] { 0x0D }, 20);
                    Thread.Sleep(30);
                    continue;
                }
                if (c == '\t')
                {
                    PressChord(new ushort[] { 0x09 }, 20);
                    Thread.Sleep(20);
                    continue;
                }
                INPUT down = new INPUT();
                down.type = INPUT_KEYBOARD;
                down.u.ki.wVk = 0;
                down.u.ki.wScan = (ushort)c;
                down.u.ki.dwFlags = KEYEVENTF_UNICODE;
                INPUT up = down;
                up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInputs(new INPUT[] { down, up });
                if (intervalMs > 0) Thread.Sleep(intervalMs);
            }
        }

        public static void PostClick(IntPtr hwnd, int screenX, int screenY, string button, bool doubleClick)
        {
            CheckStop();
            POINT pt = new POINT(screenX, screenY);
            Native.ScreenToClient(hwnd, ref pt);
            int lParam = ((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF);
            uint downMsg = Native.WM_LBUTTONDOWN, upMsg = Native.WM_LBUTTONUP, dblMsg = Native.WM_LBUTTONDBLCLK;
            IntPtr wParam = new IntPtr(0x0001);
            if (button == "right") { downMsg = Native.WM_RBUTTONDOWN; upMsg = Native.WM_RBUTTONUP; dblMsg = Native.WM_RBUTTONDBLCLK; wParam = new IntPtr(0x0002); }
            else if (button == "middle") { downMsg = Native.WM_MBUTTONDOWN; upMsg = Native.WM_MBUTTONUP; dblMsg = Native.WM_MBUTTONDBLCLK; wParam = new IntPtr(0x0010); }
            Native.PostMessage(hwnd, Native.WM_MOUSEMOVE, IntPtr.Zero, new IntPtr(lParam));
            Thread.Sleep(15);
            if (doubleClick)
            {
                Native.PostMessage(hwnd, dblMsg, wParam, new IntPtr(lParam));
                Thread.Sleep(40);
                Native.PostMessage(hwnd, upMsg, IntPtr.Zero, new IntPtr(lParam));
                Thread.Sleep(60);
            }
            Native.PostMessage(hwnd, downMsg, wParam, new IntPtr(lParam));
            Thread.Sleep(35);
            Native.PostMessage(hwnd, upMsg, IntPtr.Zero, new IntPtr(lParam));
        }

        public static int PostText(IntPtr hwnd, string text)
        {
            CheckStop();
            int posted = 0;
            foreach (char c in text)
            {
                CheckStop();
                if (c == '\r') continue;
                int code = c == '\n' ? 0x0D : (int)c;
                if (Native.PostMessage(hwnd, Native.WM_CHAR, new IntPtr(code), new IntPtr(1))) posted++;
                Thread.Sleep(4);
            }
            return posted;
        }

        public static int PostKey(IntPtr hwnd, int vk, int holdMs)
        {
            CheckStop();
            int scan = (int)Native.MapVirtualKey((uint)vk, 0);
            int lParamDown = 1 | (scan << 16);
            int posted = 0;
            if (Native.PostMessage(hwnd, Native.WM_KEYDOWN, new IntPtr(vk), new IntPtr(lParamDown))) posted++;
            Thread.Sleep(Math.Max(15, holdMs));
            int lParamUp = lParamDown | (1 << 30) | unchecked((int)0x80000000);
            if (Native.PostMessage(hwnd, Native.WM_KEYUP, new IntPtr(vk), new IntPtr(lParamUp))) posted++;
            return posted;
        }

        // 键名 → 虚拟键码
        private static readonly Dictionary<string, int> KeyMap = BuildKeyMap();
        private static Dictionary<string, int> BuildKeyMap()
        {
            Dictionary<string, int> m = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            m["ctrl"] = 0x11; m["control"] = 0x11; m["lctrl"] = 0xA2; m["rctrl"] = 0xA3;
            m["alt"] = 0x12; m["menu"] = 0x12; m["lalt"] = 0xA4; m["ralt"] = 0xA5;
            m["shift"] = 0x10; m["lshift"] = 0xA0; m["rshift"] = 0xA1;
            m["win"] = 0x5B; m["lwin"] = 0x5B; m["rwin"] = 0x5C; m["meta"] = 0x5B; m["cmd"] = 0x5B;
            m["enter"] = 0x0D; m["return"] = 0x0D; m["esc"] = 0x1B; m["escape"] = 0x1B;
            m["tab"] = 0x09; m["space"] = 0x20; m["backspace"] = 0x08; m["bksp"] = 0x08;
            m["delete"] = 0x2E; m["del"] = 0x2E; m["insert"] = 0x2D; m["ins"] = 0x2D;
            m["home"] = 0x24; m["end"] = 0x23; m["pageup"] = 0x21; m["pgup"] = 0x21;
            m["pagedown"] = 0x22; m["pgdn"] = 0x22;
            m["up"] = 0x26; m["down"] = 0x28; m["left"] = 0x25; m["right"] = 0x27;
            m["capslock"] = 0x14; m["numlock"] = 0x90; m["scrolllock"] = 0x91;
            m["printscreen"] = 0x2C; m["prtsc"] = 0x2C; m["pause"] = 0x13; m["break"] = 0x13;
            m["apps"] = 0x5D; m["contextmenu"] = 0x5D; m["multiply"] = 0x6A; m["add"] = 0x6B;
            m["subtract"] = 0x6D; m["decimal"] = 0x6E; m["divide"] = 0x6F;
            m[";"] = 0xBA; m["="] = 0xBB; m[","] = 0xBC; m["-"] = 0xBD; m["."] = 0xBE; m["/"] = 0xBF;
            m["`"] = 0xC0; m["["] = 0xDB; m["\\"] = 0xDC; m["]"] = 0xDD; m["'"] = 0xDE;
            for (int i = 1; i <= 24; i++) m["f" + i] = 0x70 + i - 1;
            for (int i = 0; i <= 9; i++) m["numpad" + i] = 0x60 + i;
            for (char c = 'a'; c <= 'z'; c++) m[c.ToString()] = 0x41 + (c - 'a');
            for (char c = '0'; c <= '9'; c++) m[c.ToString()] = 0x30 + (c - '0');
            return m;
        }

        public static int ResolveKey(string token)
        {
            if (string.IsNullOrEmpty(token)) throw new ArgumentException("empty key name");
            string t = token.Trim();
            int vk;
            if (KeyMap.TryGetValue(t, out vk)) return vk;
            if (t.Length == 1)
            {
                short scan = Native.VkKeyScan(t[0]);
                if (scan != -1) return scan & 0xFF;
                return (int)Char.ToUpperInvariant(t[0]);
            }
            throw new ArgumentException("unknown key name: " + token);
        }

        public static ushort[] ParseChord(string chord)
        {
            if (string.IsNullOrEmpty(chord)) throw new ArgumentException("empty key chord");
            string[] parts = chord.Split('+');
            List<ushort> vks = new List<ushort>();
            foreach (string part in parts)
            {
                string p = part.Trim();
                if (p.Length == 0) continue; // 允许 "Ctrl++" 形式写成 "Ctrl+Plus" 时跳过空段
                vks.Add((ushort)ResolveKey(p));
            }
            if (vks.Count == 0) throw new ArgumentException("no keys in chord: " + chord);
            if (vks.Count > 6) throw new ArgumentException("too many keys in chord (max 6): " + chord);
            return vks.ToArray();
        }

        public static void PressNamedChord(string chord, int holdMs, int repeat)
        {
            ushort[] vks = ParseChord(chord);
            bool hasEsc = false;
            foreach (ushort v in vks) if (v == Native.VK_ESCAPE) hasEsc = true;
            if (hasEsc) SuppressEscapeFor(500 + holdMs);
            for (int i = 0; i < Math.Max(1, repeat); i++)
            {
                PressChord(vks, holdMs);
                if (i + 1 < repeat) Thread.Sleep(25);
            }
        }

        // 滚动到指定元素：向元素发送 WM_MOUSEWHEEL（后台）
        public static bool PostWheel(IntPtr hwnd, int screenX, int screenY, int delta)
        {
            CheckStop();
            int lParam = ((screenY & 0xFFFF) << 16) | (screenX & 0xFFFF);
            int wParam = delta << 16;
            return Native.PostMessage(hwnd, Native.WM_MOUSEWHEEL, new IntPtr(wParam), new IntPtr(lParam));
        }
    }
}