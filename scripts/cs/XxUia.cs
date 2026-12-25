// 星弦 · XxUia：UI Automation 树遍历、元素缓存、Pattern 动作、查找
// C# 5 语法；引用 UIAutomationClient / UIAutomationTypes / WindowsBase。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Windows.Automation;

namespace Xx
{
    public sealed class UiaNode
    {
        public string Id;
        public int Depth;
        public string Role;
        public string Name;
        public string AutomationId;
        public string ClassName;
        public string Value;
        public string HelpText;
        public int Left, Top, Right, Bottom;
        public int Width { get { return Right - Left; } }
        public int Height { get { return Bottom - Top; } }
        public bool Enabled;
        public bool Offscreen;
        public bool Focused;
        public bool HasChildren;
        public int ChildCount;
        public List<string> Patterns;
        public long Hwnd;
        public uint Pid;
        public string ProcessName;
        public string AcceleratorKey;
        public string ItemStatus;
        public bool IsPassword;
        public int Generation;
    }

    public sealed class TreeResult
    {
        public List<UiaNode> Nodes = new List<UiaNode>();
        public int TotalSeen;
        public bool Truncated;
        public bool TimedOut;
        public long DurationMs;
        public long ForegroundHwnd;
        public long RootHwnd;
        public int Generation;
        public int MaxDepthReached;
        public string RootName;
        public string RootRole;
    }

    public sealed class FindCriteria
    {
        public string Text;
        public string Name;
        public string NameMatch = "contains";
        public string Role;
        public string AutomationId;
        public string ClassName;
        public string ProcessName;
        public int WindowId;
        public bool IncludeOffscreen;
        public int MaxResults = 10;
        public int TimeoutMs = 5000;
        public bool LatestOnly = true;
    }

    public static class UiaEngine
    {
        public static readonly object Sync = new object();
        private static readonly Dictionary<string, AutomationElement> Store = new Dictionary<string, AutomationElement>();
        // 每个 id 附带来源 generation / 最近访问序号 / 已转换节点缓存，供 FindInStore 避免全 Store Convert。
        private static readonly Dictionary<string, int> StoreGeneration = new Dictionary<string, int>();
        private static readonly Dictionary<string, long> StoreTouch = new Dictionary<string, long>();
        private static readonly Dictionary<string, UiaNode> StoreNodes = new Dictionary<string, UiaNode>();
        private static int _seq = 0;
        private static long _touch = 0;
        private static int _generation = 0;
        private const int StoreSoftLimit = 24000;
        private const int FindScanLimit = 6000;

        private static readonly Dictionary<string, string> PatternNames = BuildPatternMap();

        // 批量缓存请求（CacheRequest）：一次跨进程往返取回构建树所需的全部属性与常用 Pattern，
        // 避免 Convert 对每个节点逐属性 el.Current.* / GetSupportedPatterns 的 N 次跨进程调用。
        private static readonly AutomationProperty[] CachedProperties = new AutomationProperty[]
        {
            AutomationElement.NameProperty,
            AutomationElement.AutomationIdProperty,
            AutomationElement.ClassNameProperty,
            AutomationElement.HelpTextProperty,
            AutomationElement.AcceleratorKeyProperty,
            AutomationElement.ItemStatusProperty,
            AutomationElement.IsEnabledProperty,
            AutomationElement.IsOffscreenProperty,
            AutomationElement.HasKeyboardFocusProperty,
            AutomationElement.ProcessIdProperty,
            AutomationElement.BoundingRectangleProperty,
            AutomationElement.ControlTypeProperty,
            AutomationElement.IsPasswordProperty,
            AutomationElement.NativeWindowHandleProperty
        };

        private static readonly AutomationPattern[] CachedPatterns = new AutomationPattern[]
        {
            InvokePattern.Pattern,
            ValuePattern.Pattern,
            TogglePattern.Pattern,
            SelectionItemPattern.Pattern,
            ExpandCollapsePattern.Pattern,
            ScrollPattern.Pattern,
            ScrollItemPattern.Pattern,
            TextPattern.Pattern,
            WindowPattern.Pattern,
            RangeValuePattern.Pattern,
            GridPattern.Pattern,
            GridItemPattern.Pattern,
            SelectionPattern.Pattern,
            TransformPattern.Pattern,
            MultipleViewPattern.Pattern,
            DockPattern.Pattern,
            SynchronizedInputPattern.Pattern
        };

        private static readonly string[] CachedPatternShortNames = new string[]
        {
            "invoke", "value", "toggle", "select", "expand", "scroll", "scrollitem", "text",
            "window", "range", "grid", "griditem", "selection", "transform", "view", "dock",
            "syncinput"
        };

        private static CacheRequest BuildCacheRequest()
        {
            CacheRequest req = new CacheRequest();
            // Full 模式：属性/Pattern 走缓存批量读取，同时保留可用于后续动作的 live 元素引用。
            req.AutomationElementMode = AutomationElementMode.Full;
            for (int i = 0; i < CachedProperties.Length; i++) { try { req.Add(CachedProperties[i]); } catch { } }
            for (int i = 0; i < CachedPatterns.Length; i++) { try { req.Add(CachedPatterns[i]); } catch { } }
            return req;
        }

        private static Dictionary<string, string> BuildPatternMap()
        {
            Dictionary<string, string> m = new Dictionary<string, string>(StringComparer.Ordinal);
            m["InvokePatternIdentifiers.Pattern"] = "invoke";
            m["ValuePatternIdentifiers.Pattern"] = "value";
            m["TogglePatternIdentifiers.Pattern"] = "toggle";
            m["SelectionItemPatternIdentifiers.Pattern"] = "select";
            m["ExpandCollapsePatternIdentifiers.Pattern"] = "expand";
            m["ScrollPatternIdentifiers.Pattern"] = "scroll";
            m["ScrollItemPatternIdentifiers.Pattern"] = "scrollitem";
            m["TextPatternIdentifiers.Pattern"] = "text";
            m["WindowPatternIdentifiers.Pattern"] = "window";
            m["RangeValuePatternIdentifiers.Pattern"] = "range";
            m["GridPatternIdentifiers.Pattern"] = "grid";
            m["GridItemPatternIdentifiers.Pattern"] = "griditem";
            m["SelectionPatternIdentifiers.Pattern"] = "selection";
            m["TransformPatternIdentifiers.Pattern"] = "transform";
            m["MultipleViewPatternIdentifiers.Pattern"] = "view";
            m["DockPatternIdentifiers.Pattern"] = "dock";
            m["SynchronizedInputPatternIdentifiers.Pattern"] = "syncinput";
            m["LegacyIAccessiblePatternIdentifiers.Pattern"] = "legacy";
            m["AnnotationPatternIdentifiers.Pattern"] = "annotation";
            m["StylesPatternIdentifiers.Pattern"] = "styles";
            m["SpreadsheetPatternIdentifiers.Pattern"] = "spreadsheet";
            m["SpreadsheetItemPatternIdentifiers.Pattern"] = "spreadsheetitem";
            m["TablePatternIdentifiers.Pattern"] = "table";
            m["VirtualizedItemPatternIdentifiers.Pattern"] = "virtualizeditem";
            m["ItemContainerPatternIdentifiers.Pattern"] = "itemcontainer";
            return m;
        }

        public static int Generation { get { return _generation; } }

        public static void ResetStore()
        {
            lock (Sync)
            {
                Store.Clear();
                StoreGeneration.Clear();
                StoreTouch.Clear();
                StoreNodes.Clear();
                // 注意：_seq 保持单调递增，绝不归零；否则清空后新元素复用 e1 会与外层持有的旧 id 形成 ABA。
            }
        }

        private static string Register(AutomationElement el, UiaNode node)
        {
            lock (Sync)
            {
                if (Store.Count >= StoreSoftLimit)
                {
                    Store.Clear();
                    StoreGeneration.Clear();
                    StoreTouch.Clear();
                    StoreNodes.Clear();
                }
                _seq++;
                if (_seq == int.MaxValue) _seq = 1;
                string id = "e" + _seq.ToString();
                _touch++;
                Store[id] = el;
                StoreGeneration[id] = _generation;
                StoreTouch[id] = _touch;
                if (node != null) StoreNodes[id] = node;
                return id;
            }
        }

        public static void Touch(string id)
        {
            lock (Sync)
            {
                if (Store.ContainsKey(id))
                {
                    _touch++;
                    StoreTouch[id] = _touch;
                }
            }
        }

        private static UiaNode TryGetCachedNode(string id, int generation)
        {
            lock (Sync)
            {
                UiaNode cached;
                if (StoreNodes.TryGetValue(id, out cached) && cached != null && cached.Generation == generation) return cached;
                return null;
            }
        }

        public static AutomationElement Resolve(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            lock (Sync)
            {
                AutomationElement el;
                if (Store.TryGetValue(id, out el)) return el;
                return null;
            }
        }

        public static void Drop(string id)
        {
            lock (Sync)
            {
                Store.Remove(id);
                StoreGeneration.Remove(id);
                StoreTouch.Remove(id);
                StoreNodes.Remove(id);
            }
        }

        public static string RoleOf(AutomationElement el)
        {
            try
            {
                string pn = el.Current.ControlType.ProgrammaticName;
                if (pn.StartsWith("ControlType.")) return pn.Substring("ControlType.".Length);
                return pn;
            }
            catch { return "Unknown"; }
        }

        private static string SafeString(Func<string> f)
        {
            try { return f(); } catch { return null; }
        }

        private static int SafeInt(Func<int> f, int fallback)
        {
            try { return f(); } catch { return fallback; }
        }

        private static bool SafeBool(Func<bool> f, bool fallback)
        {
            try { return f(); } catch { return fallback; }
        }

        private static string Clamp(string s, int max)
        {
            if (s == null) return null;
            if (s.Length <= max) return s;
            return s.Substring(0, max) + "…";
        }

        public static List<string> PatternsOf(AutomationElement el)
        {
            List<string> outList = new List<string>();
            try
            {
                AutomationPattern[] pats = el.GetSupportedPatterns();
                for (int i = 0; i < pats.Length; i++)
                {
                    string pn = pats[i].ProgrammaticName;
                    string shortName;
                    if (PatternNames.TryGetValue(pn, out shortName)) outList.Add(shortName);
                }
            }
            catch { }
            return outList;
        }

        public static string ValueOf(AutomationElement el, out bool isPassword)
        {
            isPassword = false;
            try
            {
                isPassword = SafeBool(delegate { return el.Current.IsPassword; }, false);
                if (isPassword) return "••••••";
                object p;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p))
                {
                    ValuePattern vp = (ValuePattern)p;
                    string val = SafeString(delegate { return vp.Current.Value; });
                    return Clamp(val ?? "", 400);
                }
            }
            catch { }
            try
            {
                object p;
                if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out p))
                {
                    RangeValuePattern rp = (RangeValuePattern)p;
                    double v = rp.Current.Value;
                    return v.ToString("0.###");
                }
            }
            catch { }
            try
            {
                object p;
                if (el.TryGetCurrentPattern(TextPattern.Pattern, out p))
                {
                    TextPattern tp = (TextPattern)p;
                    string txt = SafeString(delegate { return tp.DocumentRange.GetText(400); });
                    if (!string.IsNullOrEmpty(txt)) return Clamp(txt.Replace("\r", " ").Replace("\n", " "), 300);
                }
            }
            catch { }
            return null;
        }

        
        private static List<string> PatternsOfCached(AutomationElement el)
        {
            List<string> outList = new List<string>();
            for (int i = 0; i < CachedPatterns.Length; i++)
            {
                try
                {
                    object p;
                    if (el.TryGetCachedPattern(CachedPatterns[i], out p) && p != null) outList.Add(CachedPatternShortNames[i]);
                }
                catch { }
            }
            return outList;
        }

        private static string ValueOfCached(AutomationElement el, out bool isPassword)
        {
            isPassword = false;
            try { isPassword = el.Cached.IsPassword; } catch { isPassword = false; }
            if (isPassword) return "••••••";
            try
            {
                object p;
                if (el.TryGetCachedPattern(ValuePattern.Pattern, out p) && p != null)
                {
                    ValuePattern vp = (ValuePattern)p;
                    string val = SafeString(delegate { return vp.Cached.Value; });
                    return Clamp(val ?? "", 400);
                }
            }
            catch { }
            try
            {
                object p;
                if (el.TryGetCachedPattern(RangeValuePattern.Pattern, out p) && p != null)
                {
                    RangeValuePattern rp = (RangeValuePattern)p;
                    double v = rp.Cached.Value;
                    return v.ToString("0.###");
                }
            }
            catch { }
            return null;
        }

        private static UiaNode ConvertCached(AutomationElement el, int depth, int generation)
        {
            UiaNode n = new UiaNode();
            n.Generation = generation;
            n.Depth = depth;
            string pn;
            try { pn = el.Cached.ControlType.ProgrammaticName; }
            catch (ElementNotAvailableException) { throw; }
            catch { pn = null; }
            if (string.IsNullOrEmpty(pn))
            {
                n.Role = RoleOf(el);
            }
            else if (pn.StartsWith("ControlType.")) n.Role = pn.Substring("ControlType.".Length);
            else n.Role = pn;

            string s = null;
            try { s = el.Cached.Name; } catch { }
            n.Name = Clamp(s ?? "", 240);
            s = null;
            try { s = el.Cached.AutomationId; } catch { }
            n.AutomationId = Clamp(s ?? "", 160);
            s = null;
            try { s = el.Cached.ClassName; } catch { }
            n.ClassName = Clamp(s ?? "", 160);
            s = null;
            try { s = el.Cached.HelpText; } catch { }
            n.HelpText = Clamp(s ?? "", 160);
            s = null;
            try { s = el.Cached.AcceleratorKey; } catch { }
            n.AcceleratorKey = Clamp(s ?? "", 64);
            s = null;
            try { s = el.Cached.ItemStatus; } catch { }
            n.ItemStatus = Clamp(s ?? "", 120);
            try { n.Enabled = el.Cached.IsEnabled; } catch { n.Enabled = true; }
            try { n.Offscreen = el.Cached.IsOffscreen; } catch { n.Offscreen = false; }
            try { n.Focused = el.Cached.HasKeyboardFocus; } catch { n.Focused = false; }
            try { n.Pid = (uint)el.Cached.ProcessId; } catch { n.Pid = 0; }
            bool isPwd;
            n.Value = ValueOfCached(el, out isPwd);
            n.IsPassword = isPwd;
            if (n.IsPassword) n.Value = "••••••";
            try
            {
                System.Windows.Rect r = el.Cached.BoundingRectangle;
                if (!r.IsEmpty && !double.IsInfinity(r.Left) && !double.IsNaN(r.Left))
                {
                    n.Left = (int)Math.Round(r.Left);
                    n.Top = (int)Math.Round(r.Top);
                    n.Right = (int)Math.Round(r.Right);
                    n.Bottom = (int)Math.Round(r.Bottom);
                }
            }
            catch { }
            n.Patterns = PatternsOfCached(el);
            try { n.Hwnd = (long)el.Cached.NativeWindowHandle; } catch { n.Hwnd = 0; }
            if (n.Pid != 0) n.ProcessName = Native.GetProcessName(n.Pid);
            n.Id = Register(el, n);
            return n;
        }

        private static UiaNode Convert(AutomationElement el, int depth, int generation)
        {
            UiaNode n = new UiaNode();
            n.Generation = generation;
            n.Depth = depth;
            n.Role = RoleOf(el);
            n.Name = Clamp(SafeString(delegate { return el.Current.Name; }) ?? "", 240);
            n.AutomationId = Clamp(SafeString(delegate { return el.Current.AutomationId; }) ?? "", 160);
            n.ClassName = Clamp(SafeString(delegate { return el.Current.ClassName; }) ?? "", 160);
            n.HelpText = Clamp(SafeString(delegate { return el.Current.HelpText; }) ?? "", 160);
            n.AcceleratorKey = Clamp(SafeString(delegate { return el.Current.AcceleratorKey; }) ?? "", 64);
            n.ItemStatus = Clamp(SafeString(delegate { return el.Current.ItemStatus; }) ?? "", 120);
            n.Enabled = SafeBool(delegate { return el.Current.IsEnabled; }, true);
            n.Offscreen = SafeBool(delegate { return el.Current.IsOffscreen; }, false);
            n.Focused = SafeBool(delegate { return el.Current.HasKeyboardFocus; }, false);
            n.Pid = (uint)SafeInt(delegate { return el.Current.ProcessId; }, 0);
            bool isPwd;
            n.Value = ValueOf(el, out isPwd);
            n.IsPassword = isPwd || SafeBool(delegate { return el.Current.IsPassword; }, false);
            if (n.IsPassword) n.Value = "••••••";
            try
            {
                System.Windows.Rect r = el.Current.BoundingRectangle;
                if (!r.IsEmpty && !double.IsInfinity(r.Left) && !double.IsNaN(r.Left))
                {
                    n.Left = (int)Math.Round(r.Left);
                    n.Top = (int)Math.Round(r.Top);
                    n.Right = (int)Math.Round(r.Right);
                    n.Bottom = (int)Math.Round(r.Bottom);
                }
            }
            catch { }
            n.Patterns = PatternsOf(el);
            n.Hwnd = (long)SafeInt(delegate { return el.Current.NativeWindowHandle; }, 0);
            if (n.Pid != 0) n.ProcessName = Native.GetProcessName(n.Pid);
            n.Id = Register(el, n);
            return n;
        }

        public static TreeResult BuildTree(int maxNodes, int maxDepth, int timeoutMs, bool foregroundOnly, long hwndFilter)
        {
            Stopwatch sw = Stopwatch.StartNew();
            TreeResult result = new TreeResult();
            _generation++;
            result.Generation = _generation;
            int generation = _generation;
            IntPtr fg = Native.GetForegroundWindow();
            result.ForegroundHwnd = fg.ToInt64();
            AutomationElement root = null;
            try
            {
                if (hwndFilter > 0)
                {
                    root = AutomationElement.FromHandle(new IntPtr(hwndFilter));
                    result.RootHwnd = hwndFilter;
                }
                else if (foregroundOnly && fg != IntPtr.Zero)
                {
                    root = AutomationElement.FromHandle(fg);
                    result.RootHwnd = fg.ToInt64();
                }
                else
                {
                    root = AutomationElement.RootElement;
                    result.RootHwnd = 0;
                }
            }
            catch (Exception ex)
            {
                result.Truncated = false;
                result.TimedOut = false;
                result.DurationMs = sw.ElapsedMilliseconds;
                throw new InvalidOperationException("cannot access UIA root: " + ex.Message);
            }
            if (root == null) return result;
            result.RootName = SafeString(delegate { return root.Current.Name; }) ?? "";
            result.RootRole = RoleOf(root);
            TreeWalker walker = TreeWalker.ControlViewWalker;
            Stack<object[]> stack = new Stack<object[]>();
            stack.Push(new object[] { root, 0 });
            CacheRequest req = null;
            try { req = BuildCacheRequest(); } catch { req = null; }
            bool pushed = false;
            if (req != null)
            {
                try { req.Push(); pushed = true; }
                catch { req = null; pushed = false; }
            }
            bool profile = Environment.GetEnvironmentVariable("XX_UIA_PROFILE") == "1";
            long profileConvertTicks = 0;
            long profileChildTicks = 0;
            long profileRootTicks = 0;
            int profileCachedCount = 0;
            try
            {
                while (stack.Count > 0)
                {
                    if (sw.ElapsedMilliseconds > timeoutMs) { result.TimedOut = true; break; }
                    if (result.Nodes.Count >= maxNodes) { result.Truncated = true; break; }
                    object[] item = stack.Pop();
                    AutomationElement el = (AutomationElement)item[0];
                    int depth = (int)item[1];
                    result.TotalSeen++;
                    bool isRoot = depth == 0 && ReferenceEquals(el, root);
                    UiaNode node;
                    long p0 = profile ? Stopwatch.GetTimestamp() : 0;
                    try
                    {
                        if (isRoot || req == null)
                        {
                            node = Convert(el, depth, generation);
                        }
                        else
                        {
                            node = ConvertCached(el, depth, generation);
                        }
                    }
                    catch (ElementNotAvailableException) { continue; }
                    catch (Exception) { continue; }
                    if (profile)
                    {
                        long dt = Stopwatch.GetTimestamp() - p0;
                        if (isRoot) profileRootTicks += dt; else { profileConvertTicks += dt; profileCachedCount++; }
                    }
                    if (depth > result.MaxDepthReached) result.MaxDepthReached = depth;
                    // 子元素计数与入栈：使用 CacheRequest 重载一次性带回子元素缓存属性
                    List<AutomationElement> children = new List<AutomationElement>();
                    long pc = profile ? Stopwatch.GetTimestamp() : 0;
                    if (depth < maxDepth)
                    {
                        try
                        {
                            // 一次 FindAll(Children) 取回同一父节点下全部 ControlView 子元素（含缓存属性），
                            // 相比 GetFirstChild + 每个 GetNextSibling 的逐子节点跨进程往返显著减少调用次数。
                            bool got = false;
                            try
                            {
                                Condition childCond = walker.Condition;
                                AutomationElementCollection col = el.FindAll(TreeScope.Children, childCond);
                                if (col != null)
                                {
                                    got = true;
                                    int count = col.Count;
                                    for (int ci = 0; ci < count && ci < 2000; ci++)
                                    {
                                        AutomationElement child = col[ci];
                                        if (child == null) continue;
                                        children.Add(child);
                                        if (stack.Count + children.Count + result.Nodes.Count >= maxNodes) { result.Truncated = true; break; }
                                    }
                                }
                            }
                            catch { got = false; }
                            if (!got)
                            {
                                AutomationElement child = (req != null && pushed) ? walker.GetFirstChild(el, req) : walker.GetFirstChild(el);
                                int guard = 0;
                                while (child != null && guard++ < 2000)
                                {
                                    children.Add(child);
                                    child = (req != null && pushed) ? walker.GetNextSibling(child, req) : walker.GetNextSibling(child);
                                    if (stack.Count + children.Count + result.Nodes.Count >= maxNodes) { result.Truncated = true; break; }
                                }
                            }
                        }
                        catch { }
                    }
                    else
                    {
                        try
                        {
                            AutomationElement first = (req != null && pushed) ? walker.GetFirstChild(el, req) : walker.GetFirstChild(el);
                            if (first != null) { node.HasChildren = true; result.Truncated = true; }
                        }
                        catch { }
                    }
                    if (profile) profileChildTicks += Stopwatch.GetTimestamp() - pc;
                    node.ChildCount = children.Count;
                    node.HasChildren = children.Count > 0 || node.HasChildren;
                    result.Nodes.Add(node);
                    for (int i = children.Count - 1; i >= 0; i--)
                    {
                        stack.Push(new object[] { children[i], depth + 1 });
                    }
                }
            }
            finally
            {
                if (pushed) { try { req.Pop(); } catch { } }
            }
            if (profile)
            {
                try
                {
                    double msPerTick = 1000.0 / Stopwatch.Frequency;
                    Console.Error.WriteLine(string.Format("[xx-uia-profile] total={0}ms root={1}ms convertCached({2})={3}ms walkChildren={4}ms nodes={5}",
                        sw.ElapsedMilliseconds, (long)(profileRootTicks * msPerTick), profileCachedCount, (long)(profileConvertTicks * msPerTick), (long)(profileChildTicks * msPerTick), result.Nodes.Count));
                }
                catch { }
            }
            result.DurationMs = sw.ElapsedMilliseconds;
            return result;
        }

        public static UiaNode DescribeElement(AutomationElement el, int depth)
        {
            UiaNode node = Convert(el, depth, _generation);
            return node;
        }

        public static List<UiaNode> FindInStore(FindCriteria c)
        {
            Stopwatch sw = Stopwatch.StartNew();
            int timeoutMs = c.TimeoutMs > 0 ? c.TimeoutMs : 5000;
            int maxResults = c.MaxResults > 0 ? Math.Min(c.MaxResults, 200) : 10;
            int currentGen = _generation;
            List<KeyValuePair<string, AutomationElement>> snapshot = new List<KeyValuePair<string, AutomationElement>>();
            int latestGenerationCount = 0;
            lock (Sync)
            {
                foreach (KeyValuePair<string, AutomationElement> kv in Store)
                {
                    int gen;
                    if (StoreGeneration.TryGetValue(kv.Key, out gen) && gen == currentGen) latestGenerationCount++;
                }
                if (c.LatestOnly && latestGenerationCount > 0)
                {
                    // 优先最近一次 BuildTree 的 generation：节点缓存齐全，过滤命中率最高且无需重新跨进程读取属性。
                    foreach (KeyValuePair<string, AutomationElement> kv in Store)
                    {
                        int gen;
                        if (StoreGeneration.TryGetValue(kv.Key, out gen) && gen == currentGen) snapshot.Add(kv);
                    }
                }
                else
                {
                    // 无当前树时按最近访问序号倒序取上限 FindScanLimit 个，避免全 Store 无限遍历。
                    List<KeyValuePair<long, KeyValuePair<string, AutomationElement>>> recent = new List<KeyValuePair<long, KeyValuePair<string, AutomationElement>>>();
                    foreach (KeyValuePair<string, AutomationElement> kv in Store)
                    {
                        long touch = 0;
                        StoreTouch.TryGetValue(kv.Key, out touch);
                        recent.Add(new KeyValuePair<long, KeyValuePair<string, AutomationElement>>(touch, kv));
                    }
                    recent.Sort(delegate(KeyValuePair<long, KeyValuePair<string, AutomationElement>> a, KeyValuePair<long, KeyValuePair<string, AutomationElement>> b)
                    {
                        return b.Key.CompareTo(a.Key);
                    });
                    int take = Math.Min(recent.Count, FindScanLimit);
                    for (int i = 0; i < take; i++) snapshot.Add(recent[i].Value);
                }
            }
            List<UiaNode> hits = new List<UiaNode>();
            string text = string.IsNullOrEmpty(c.Text) ? null : c.Text.Trim();
            string name = string.IsNullOrEmpty(c.Name) ? null : c.Name.Trim();
            string role = string.IsNullOrEmpty(c.Role) ? null : c.Role.Trim().ToLowerInvariant();
            string aid = string.IsNullOrEmpty(c.AutomationId) ? null : c.AutomationId.Trim();
            string cls = string.IsNullOrEmpty(c.ClassName) ? null : c.ClassName.Trim();
            string proc = string.IsNullOrEmpty(c.ProcessName) ? null : c.ProcessName.Trim().ToLowerInvariant();
            int scanned = 0;
            foreach (KeyValuePair<string, AutomationElement> kv in snapshot)
            {
                if (hits.Count >= maxResults) break;
                if ((scanned & 63) == 0 && sw.ElapsedMilliseconds > timeoutMs) break;
                scanned++;
                AutomationElement el = kv.Value;
                try
                {
                    UiaNode n = TryGetCachedNode(kv.Key, currentGen);
                    if (n == null) n = Convert(el, 0, currentGen);
                    if (c.WindowId > 0)
                    {
                        long hwnd = n.Hwnd;
                        if (hwnd != 0 && hwnd != c.WindowId)
                        {
                            // 用祖先链判定是否属于该窗口（只对可能命中的候选做昂贵回溯）
                            bool belongs = false;
                            try
                            {
                                AutomationElement cur = el;
                                for (int up = 0; up < 12 && cur != null; up++)
                                {
                                    if (cur.Current.NativeWindowHandle == c.WindowId) { belongs = true; break; }
                                    cur = TreeWalker.ControlViewWalker.GetParent(cur);
                                }
                            }
                            catch { }
                            if (!belongs) continue;
                        }
                    }
                    if (!c.IncludeOffscreen && n.Offscreen) continue;
                    if (role != null && n.Role.ToLowerInvariant() != role) continue;
                    if (aid != null && !string.Equals(n.AutomationId, aid, StringComparison.OrdinalIgnoreCase)) continue;
                    if (cls != null && n.ClassName.IndexOf(cls, StringComparison.OrdinalIgnoreCase) < 0) continue;
                    if (proc != null && (n.ProcessName == null || n.ProcessName.ToLowerInvariant().IndexOf(proc, StringComparison.OrdinalIgnoreCase) < 0)) continue;
                    if (name != null)
                    {
                        string candidate = n.Name ?? "";
                        bool ok;
                        if (c.NameMatch == "exact") ok = string.Equals(candidate, name, StringComparison.OrdinalIgnoreCase);
                        else if (c.NameMatch == "regex")
                        {
                            try { ok = System.Text.RegularExpressions.Regex.IsMatch(candidate, name, System.Text.RegularExpressions.RegexOptions.IgnoreCase); }
                            catch { ok = false; }
                        }
                        else ok = candidate.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0;
                        if (!ok) continue;
                    }
                    if (text != null)
                    {
                        bool match = (n.Name ?? "").IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0
                            || (n.Value ?? "").IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0
                            || (n.HelpText ?? "").IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0
                            || (n.ItemStatus ?? "").IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0;
                        if (!match) continue;
                    }
                    Touch(kv.Key);
                    hits.Add(n);
                }
                catch (ElementNotAvailableException)
                {
                    Drop(kv.Key);
                }
                catch { }
            }
            return hits;
        }

        public static AutomationElement FromPoint(int x, int y)
        {
            try { return AutomationElement.FromPoint(new System.Windows.Point(x, y)); }
            catch { return null; }
        }

        public static string PerformPattern(AutomationElement el, string action)
        {
            return PerformPattern(el, action, "");
        }

        public static string PerformPattern(AutomationElement el, string action, string arg)
        {
            object p;
            switch (action)
            {
                case "invoke":
                    if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p))
                    {
                        ((InvokePattern)p).Invoke();
                        return "invoked InvokePattern";
                    }
                    break;
                case "toggle":
                    if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p))
                    {
                        TogglePattern tp = (TogglePattern)p;
                        ToggleState before = tp.Current.ToggleState;
                        tp.Toggle();
                        ToggleState after = tp.Current.ToggleState;
                        return "toggled " + before + " -> " + after;
                    }
                    break;
                case "select":
                    if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p))
                    {
                        SelectionItemPattern sp = (SelectionItemPattern)p;
                        sp.Select();
                        return "selected";
                    }
                    break;
                case "expand":
                    if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p))
                    {
                        ((ExpandCollapsePattern)p).Expand();
                        return "expanded";
                    }
                    break;
                case "collapse":
                    if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p))
                    {
                        ((ExpandCollapsePattern)p).Collapse();
                        return "collapsed";
                    }
                    break;
                case "range":
                case "set_range":
                    if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out p))
                    {
                        RangeValuePattern rp = (RangeValuePattern)p;
                        if (rp.Current.IsReadOnly) throw new InvalidOperationException("RangeValuePattern is read-only");
                        double requested;
                        if (!double.TryParse(arg ?? "", System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out requested))
                        {
                            throw new InvalidOperationException("range action requires numeric value");
                        }
                        double min = rp.Current.Minimum;
                        double max = rp.Current.Maximum;
                        double clamped = Math.Max(min, Math.Min(max, requested));
                        rp.SetValue(clamped);
                        double actual = rp.Current.Value;
                        return "range set " + clamped.ToString(System.Globalization.CultureInfo.InvariantCulture) + " (readback " + actual.ToString(System.Globalization.CultureInfo.InvariantCulture) + ")";
                    }
                    break;
                case "scroll_item":
                case "scroll_into_view":
                    if (el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out p))
                    {
                        ((ScrollItemPattern)p).ScrollIntoView();
                        return "scrolled into view";
                    }
                    break;
                default:
                    throw new InvalidOperationException("unknown pattern action: " + action);
            }
            // 回退：容错尝试别的 Pattern
            if (action == "invoke" && el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p))
            {
                ((SelectionItemPattern)p).Select();
                return "selected (fallback Select)";
            }
            if (action == "select" && el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p))
            {
                ((SelectionItemPattern)p).Select();
                return "selected";
            }
            throw new InvalidOperationException("element does not support pattern action '" + action + "'");
        }

        public static string SetValue(AutomationElement el, string value, out string readBack)
        {
            readBack = null;
            object p;
            if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out p))
            {
                throw new InvalidOperationException("element does not support ValuePattern");
            }
            ValuePattern vp = (ValuePattern)p;
            if (vp.Current.IsReadOnly) throw new InvalidOperationException("element ValuePattern is read-only");
            vp.SetValue(value ?? "");
            try { readBack = vp.Current.Value; } catch { readBack = null; }
            return "value set";
        }

        public static bool FocusElement(AutomationElement el)
        {
            try { el.SetFocus(); return true; }
            catch { return false; }
        }

        public static string HasPattern(AutomationElement el, AutomationPattern pattern)
        {
            object p;
            try { return el.TryGetCurrentPattern(pattern, out p) ? "yes" : "no"; }
            catch { return "no"; }
        }
    }
}