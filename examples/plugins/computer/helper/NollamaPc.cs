// Windows desktop helper for the Nollama "computer" plugin.
// Compiled at runtime by PowerShell's Add-Type (C# 5), driven by helper.ps1 over stdin/stdout JSON lines.
// All coordinates here are physical screen pixels (the process is DPI aware).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

public static class NollamaPc
{
    // ---------------- Win32 ----------------
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4;
    const uint MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4, MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x20, MOUSEEVENTF_MIDDLEUP = 0x40, MOUSEEVENTF_WHEEL = 0x800, MOUSEEVENTF_HWHEEL = 0x1000;

    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScan(char c);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

    public static void Init() { SetProcessDPIAware(); }

    // ---------------- protocol ----------------
    public static string Handle(string line)
    {
        var res = new Dictionary<string, object>();
        try
        {
            var req = Json.Deserialize<Dictionary<string, object>>(line);
            if (req.ContainsKey("id")) res["id"] = req["id"];
            var a = (req.ContainsKey("args") && req["args"] is Dictionary<string, object>) ? (Dictionary<string, object>)req["args"] : new Dictionary<string, object>();
            res["result"] = Dispatch((string)req["cmd"], a);
            res["ok"] = true;
        }
        catch (Exception e)
        {
            res["ok"] = false;
            res["error"] = e.InnerException != null ? e.InnerException.Message : e.Message;
        }
        return Json.Serialize(res);
    }

    static object Dispatch(string cmd, Dictionary<string, object> a)
    {
        switch (cmd)
        {
            case "ping": return "pong";
            case "screeninfo": return ScreenInfo();
            case "screenshot": return Screenshot(Int(a, "maxWidth", 1280), Int(a, "quality", 70), Bool(a, "grid", true), Int(a, "monitor", 0));
            case "cursor": { POINT p; GetCursorPos(out p); return new Dictionary<string, object> { { "x", p.X }, { "y", p.Y } }; }
            case "move": Failsafe(); SetCursorPos(Int(a, "x", 0), Int(a, "y", 0)); return "ok";
            case "click": Failsafe(); Click(Int(a, "x", 0), Int(a, "y", 0), Str(a, "button", "left"), Int(a, "count", 1)); return "ok";
            case "drag": Failsafe(); Drag(Int(a, "x1", 0), Int(a, "y1", 0), Int(a, "x2", 0), Int(a, "y2", 0), Str(a, "button", "left")); return "ok";
            case "scroll": Failsafe(); Scroll(a.ContainsKey("x") ? (int?)Int(a, "x", 0) : null, a.ContainsKey("y") ? (int?)Int(a, "y", 0) : null, Int(a, "amount", 5), Bool(a, "horizontal", false)); return "ok";
            case "keys": Failsafe(); KeyCombo(Str(a, "combo", "")); return "ok";
            case "type": Failsafe(); TypeText(Str(a, "text", ""), Int(a, "delayMs", 5)); return "ok";
            case "windows": return ListWindows();
            case "focus": return Focus(new IntPtr(Convert.ToInt64(a["hwnd"])));
            case "foreground": return WindowInfo(GetForegroundWindow());
            case "uia": return UiElements(Int(a, "max", 150));
        }
        throw new Exception("Unknown command " + cmd);
    }

    static int Int(Dictionary<string, object> a, string k, int d) { return a.ContainsKey(k) && a[k] != null ? (int)Math.Round(Convert.ToDouble(a[k])) : d; }
    static bool Bool(Dictionary<string, object> a, string k, bool d) { return a.ContainsKey(k) && a[k] != null ? Convert.ToBoolean(a[k]) : d; }
    static string Str(Dictionary<string, object> a, string k, string d) { return a.ContainsKey(k) && a[k] != null ? Convert.ToString(a[k]) : d; }

    // Slam the mouse into the top-left corner of the whole desktop to stop all input.
    static void Failsafe()
    {
        POINT p; GetCursorPos(out p);
        Rectangle v = SystemInformation.VirtualScreen;
        if (p.X <= v.Left + 2 && p.Y <= v.Top + 2) throw new Exception("FAILSAFE: the mouse is in the top-left corner of the screen, so all input was stopped.");
    }

    // ---------------- screen ----------------
    // Monitors numbered 1..n from left to right (then top to bottom).
    static Screen[] Monitors()
    {
        Screen[] all = (Screen[])Screen.AllScreens.Clone();
        Array.Sort(all, delegate (Screen x, Screen y) { int c = x.Bounds.Left.CompareTo(y.Bounds.Left); return c != 0 ? c : x.Bounds.Top.CompareTo(y.Bounds.Top); });
        return all;
    }

    static Dictionary<string, object> ScreenInfo()
    {
        var list = new List<object>();
        Screen[] all = Monitors();
        for (int i = 0; i < all.Length; i++)
        {
            Rectangle b = all[i].Bounds;
            list.Add(new Dictionary<string, object> { { "index", i + 1 }, { "left", b.Left }, { "top", b.Top }, { "width", b.Width }, { "height", b.Height }, { "primary", all[i].Primary } });
        }
        Rectangle v = SystemInformation.VirtualScreen;
        return new Dictionary<string, object> {
            { "monitors", list },
            { "virtualLeft", v.Left }, { "virtualTop", v.Top }, { "virtualWidth", v.Width }, { "virtualHeight", v.Height }
        };
    }

    // monitor: 1..n, or 0 = the monitor showing the active window.
    static Dictionary<string, object> Screenshot(int maxWidth, int quality, bool grid, int monitor)
    {
        Screen[] all = Monitors();
        Screen scr;
        if (monitor >= 1 && monitor <= all.Length) scr = all[monitor - 1];
        else if (monitor == 0)
        {
            IntPtr fgw = GetForegroundWindow();
            scr = fgw != IntPtr.Zero ? Screen.FromHandle(fgw) : Screen.PrimaryScreen;
        }
        else throw new Exception("There is no monitor " + monitor + ". Monitors: 1.." + all.Length);
        int monIndex = Array.IndexOf(all, scr) + 1;
        if (monIndex == 0) { for (int i = 0; i < all.Length; i++) if (all[i].DeviceName == scr.DeviceName) monIndex = i + 1; }
        Rectangle b = scr.Bounds;
        double scale = Math.Min(1.0, (double)maxWidth / b.Width);
        int w = (int)Math.Round(b.Width * scale), h = (int)Math.Round(b.Height * scale);
        POINT cur; GetCursorPos(out cur);

        using (var full = new Bitmap(b.Width, b.Height, PixelFormat.Format24bppRgb))
        {
            using (var g = Graphics.FromImage(full)) g.CopyFromScreen(b.Left, b.Top, 0, 0, b.Size, CopyPixelOperation.SourceCopy);
            using (var outBmp = new Bitmap(w, h, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(outBmp))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.DrawImage(full, 0, 0, w, h);
                    if (grid) DrawGrid(g, w, h);
                    // Mark the mouse pointer so the model can see where it is.
                    float cx = (float)((cur.X - b.Left) * scale), cy = (float)((cur.Y - b.Top) * scale);
                    if (cx >= 0 && cy >= 0 && cx < w && cy < h)
                    {
                        using (var pen = new Pen(Color.Red, 2)) { g.DrawEllipse(pen, cx - 7, cy - 7, 14, 14); g.DrawLine(pen, cx - 11, cy, cx + 11, cy); g.DrawLine(pen, cx, cy - 11, cx, cy + 11); }
                    }
                }
                var enc = Array.Find(ImageCodecInfo.GetImageEncoders(), delegate (ImageCodecInfo c) { return c.MimeType == "image/jpeg"; });
                var ps = new EncoderParameters(1);
                ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(20, Math.Min(95, quality)));
                using (var ms = new MemoryStream())
                {
                    outBmp.Save(ms, enc, ps);
                    return new Dictionary<string, object> {
                        { "image", Convert.ToBase64String(ms.ToArray()) }, { "width", w }, { "height", h },
                        { "screenLeft", b.Left }, { "screenTop", b.Top }, { "screenWidth", b.Width }, { "screenHeight", b.Height },
                        { "scale", scale }, { "monitor", monIndex }, { "monitors", all.Length }, { "primary", scr.Primary },
                        { "foreground", WindowInfo(GetForegroundWindow()) }
                    };
                }
            }
        }
    }

    // Faint coordinate grid every 100 screenshot pixels, labelled along the top and left edges.
    static void DrawGrid(Graphics g, int w, int h)
    {
        using (var pen = new Pen(Color.FromArgb(70, 255, 0, 255), 1))
        using (var font = new Font("Segoe UI", 9, FontStyle.Bold, GraphicsUnit.Pixel))
        using (var bg = new SolidBrush(Color.FromArgb(170, 0, 0, 0)))
        using (var fg = new SolidBrush(Color.FromArgb(255, 255, 120, 255)))
        {
            for (int x = 100; x < w; x += 100) g.DrawLine(pen, x, 0, x, h);
            for (int y = 100; y < h; y += 100) g.DrawLine(pen, 0, y, w, y);
            for (int x = 100; x < w; x += 100) Label(g, font, bg, fg, x.ToString(), x + 2, 1);
            for (int y = 100; y < h; y += 100) Label(g, font, bg, fg, y.ToString(), 1, y + 1);
        }
    }
    static void Label(Graphics g, Font f, Brush bg, Brush fg, string s, float x, float y)
    {
        SizeF sz = g.MeasureString(s, f);
        g.FillRectangle(bg, x, y, sz.Width, sz.Height);
        g.DrawString(s, f, fg, x, y);
    }

    // ---------------- mouse ----------------
    static INPUT MouseInput(uint flags, int data)
    {
        var i = new INPUT { type = INPUT_MOUSE };
        i.u.mi = new MOUSEINPUT { dwFlags = flags, mouseData = unchecked((uint)data) };
        return i;
    }
    static void Send(params INPUT[] inputs) { SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))); }

    static void ButtonFlags(string button, out uint down, out uint up)
    {
        switch ((button ?? "left").ToLowerInvariant())
        {
            case "right": down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; break;
            case "middle": down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; break;
            default: down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; break;
        }
    }

    static void Click(int x, int y, string button, int count)
    {
        uint down, up; ButtonFlags(button, out down, out up);
        SetCursorPos(x, y);
        Thread.Sleep(40);
        for (int i = 0; i < Math.Max(1, Math.Min(3, count)); i++)
        {
            Send(MouseInput(down, 0));
            Thread.Sleep(15);
            Send(MouseInput(up, 0));
            Thread.Sleep(60);
        }
    }

    static void Drag(int x1, int y1, int x2, int y2, string button)
    {
        uint down, up; ButtonFlags(button, out down, out up);
        SetCursorPos(x1, y1);
        Thread.Sleep(60);
        Send(MouseInput(down, 0));
        Thread.Sleep(80);
        const int steps = 20;
        for (int i = 1; i <= steps; i++)
        {
            SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
            Thread.Sleep(15);
        }
        Thread.Sleep(80);
        Send(MouseInput(up, 0));
    }

    // amount: wheel notches; positive scrolls down (or right when horizontal).
    static void Scroll(int? x, int? y, int amount, bool horizontal)
    {
        if (x.HasValue && y.HasValue) { SetCursorPos(x.Value, y.Value); Thread.Sleep(40); }
        int sign = amount < 0 ? -1 : 1;
        for (int i = 0; i < Math.Min(50, Math.Abs(amount)); i++)
        {
            if (horizontal) Send(MouseInput(MOUSEEVENTF_HWHEEL, 120 * sign));
            else Send(MouseInput(MOUSEEVENTF_WHEEL, -120 * sign));
            Thread.Sleep(20);
        }
    }

    // ---------------- keyboard ----------------
    static INPUT KeyInput(ushort vk, ushort scan, uint flags)
    {
        var i = new INPUT { type = INPUT_KEYBOARD };
        i.u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags };
        return i;
    }

    static readonly Dictionary<string, int> Keys = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) {
        { "enter", 0x0D }, { "return", 0x0D }, { "tab", 0x09 }, { "esc", 0x1B }, { "escape", 0x1B }, { "space", 0x20 },
        { "backspace", 0x08 }, { "delete", 0x2E }, { "del", 0x2E }, { "insert", 0x2D }, { "ins", 0x2D },
        { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pgup", 0x21 }, { "pagedown", 0x22 }, { "pgdn", 0x22 },
        { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 },
        { "ctrl", 0x11 }, { "control", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "win", 0x5B }, { "windows", 0x5B }, { "meta", 0x5B }, { "cmd", 0x5B },
        { "capslock", 0x14 }, { "printscreen", 0x2C }, { "prtsc", 0x2C }, { "menu", 0x5D }, { "apps", 0x5D }, { "contextmenu", 0x5D },
        { "volumeup", 0xAF }, { "volumedown", 0xAE }, { "volumemute", 0xAD }, { "mute", 0xAD },
        { "playpause", 0xB3 }, { "nexttrack", 0xB0 }, { "prevtrack", 0xB1 }, { "plus", 0xBB }, { "minus", 0xBD },
    };
    static readonly HashSet<int> Extended = new HashSet<int> { 0x2D, 0x2E, 0x24, 0x23, 0x21, 0x22, 0x25, 0x26, 0x27, 0x28, 0x5B, 0x5D, 0x2C };

    static int Vk(string name)
    {
        name = name.Trim();
        int vk;
        if (Keys.TryGetValue(name, out vk)) return vk;
        if (name.Length > 1 && (name[0] == 'f' || name[0] == 'F'))
        {
            int n;
            if (int.TryParse(name.Substring(1), out n) && n >= 1 && n <= 24) return 0x70 + n - 1;
        }
        if (name.Length == 1)
        {
            char c = name[0];
            if (c >= 'a' && c <= 'z') return c - 'a' + 0x41;
            if (c >= 'A' && c <= 'Z') return c;
            if (c >= '0' && c <= '9') return c;
            short s = VkKeyScan(c);
            if (s != -1) return s & 0xFF;
        }
        throw new Exception("Unknown key \"" + name + "\". Use names like ctrl, shift, alt, win, enter, tab, esc, up, f5, a, 1.");
    }

    // "ctrl+shift+t": hold the modifiers, tap the last key, release in reverse order.
    static void KeyCombo(string combo)
    {
        if (string.IsNullOrWhiteSpace(combo)) throw new Exception("No keys given");
        string[] parts = combo.Split('+');
        var vks = new List<int>();
        foreach (string p in parts) { if (p.Trim().Length > 0) vks.Add(Vk(p)); else if (combo.EndsWith("+")) vks.Add(0xBB); }
        foreach (int vk in vks) { Send(KeyInput((ushort)vk, 0, Extended.Contains(vk) ? KEYEVENTF_EXTENDEDKEY : 0)); Thread.Sleep(12); }
        for (int i = vks.Count - 1; i >= 0; i--) { Send(KeyInput((ushort)vks[i], 0, KEYEVENTF_KEYUP | (Extended.Contains(vks[i]) ? KEYEVENTF_EXTENDEDKEY : 0))); Thread.Sleep(12); }
    }

    // Types text as Unicode characters, so it works for any keyboard layout and language.
    static void TypeText(string text, int delayMs)
    {
        foreach (char c in text)
        {
            if (c == '\r') continue;
            if (c == '\n') { KeyCombo("enter"); }
            else if (c == '\t') { KeyCombo("tab"); }
            else { Send(KeyInput(0, c, KEYEVENTF_UNICODE), KeyInput(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)); }
            if (delayMs > 0) Thread.Sleep(delayMs);
        }
    }

    // ---------------- windows ----------------
    static Dictionary<string, object> WindowInfo(IntPtr h)
    {
        if (h == IntPtr.Zero) return null;
        var sb = new StringBuilder(GetWindowTextLength(h) + 1);
        GetWindowText(h, sb, sb.Capacity);
        RECT r; GetWindowRect(h, out r);
        uint pid; GetWindowThreadProcessId(h, out pid);
        string proc = "";
        try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
        return new Dictionary<string, object> {
            { "hwnd", h.ToInt64() }, { "title", sb.ToString() }, { "process", proc }, { "pid", (long)pid },
            { "x", r.Left }, { "y", r.Top }, { "width", r.Right - r.Left }, { "height", r.Bottom - r.Top },
            { "minimized", IsIconic(h) }
        };
    }

    static List<object> ListWindows()
    {
        var list = new List<object>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows(delegate (IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h) || GetWindowTextLength(h) == 0) return true;
            if ((GetWindowLong(h, -20) & 0x80) != 0) return true;   // WS_EX_TOOLWINDOW
            if (GetWindow(h, 4) != IntPtr.Zero) return true;         // owned popups
            int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // hidden UWP shells
            var info = WindowInfo(h);
            info["foreground"] = h == fg;
            list.Add(info);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    static Dictionary<string, object> Focus(IntPtr h)
    {
        if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
        // Windows only lets the foreground owner hand over focus. Temporarily sharing input state with the
        // current foreground thread gives us that right without sending any keys. (An Alt tap would also
        // work, but it puts many apps into menu mode and swallows the next keystroke.)
        uint pid;
        uint me = GetCurrentThreadId();
        uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        uint targetThread = GetWindowThreadProcessId(h, out pid);
        bool a1 = fgThread != me && AttachThreadInput(me, fgThread, true);
        bool a2 = targetThread != me && targetThread != fgThread && AttachThreadInput(me, targetThread, true);
        try { BringWindowToTop(h); SetForegroundWindow(h); }
        finally
        {
            if (a2) AttachThreadInput(me, targetThread, false);
            if (a1) AttachThreadInput(me, fgThread, false);
        }
        Thread.Sleep(150);
        if (GetForegroundWindow() != h)
        {
            // Last resort: minimizing and restoring a window makes Windows activate it.
            ShowWindow(h, 6); // SW_MINIMIZE
            ShowWindow(h, 9); // SW_RESTORE
            Thread.Sleep(250);
        }
        var info = WindowInfo(GetForegroundWindow());
        info["focused"] = GetForegroundWindow() == h;
        return info;
    }

    // ---------------- UI Automation ----------------
    static readonly ControlType[] Interesting = {
        ControlType.Button, ControlType.Edit, ControlType.Hyperlink, ControlType.MenuItem, ControlType.ListItem,
        ControlType.TabItem, ControlType.CheckBox, ControlType.RadioButton, ControlType.ComboBox, ControlType.TreeItem,
        ControlType.SplitButton, ControlType.DataItem, ControlType.Slider, ControlType.Spinner, ControlType.Document
    };

    // Clickable/typeable elements in the foreground window, with their screen rectangles.
    static Dictionary<string, object> UiElements(int max)
    {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) throw new Exception("No foreground window");
        AutomationElement root = AutomationElement.FromHandle(fg);
        var types = new List<Condition>();
        foreach (var t in Interesting) types.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, t));
        Condition cond = new AndCondition(new OrCondition(types.ToArray()), new PropertyCondition(AutomationElement.IsOffscreenProperty, false));

        var cr = new CacheRequest();
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsEnabledProperty);
        cr.Add(AutomationElement.AutomationIdProperty);
        cr.Add(AutomationElement.HelpTextProperty);
        cr.TreeScope = TreeScope.Element;

        var items = new List<object>();
        int total = 0;
        using (cr.Activate())
        {
            AutomationElementCollection found = root.FindAll(TreeScope.Descendants, cond);
            total = found.Count;
            foreach (AutomationElement el in found)
            {
                if (items.Count >= max) break;
                System.Windows.Rect r;
                try { r = el.Cached.BoundingRectangle; } catch { continue; }
                if (r.IsEmpty || r.Width < 2 || r.Height < 2 || double.IsInfinity(r.Width)) continue;
                string name = el.Cached.Name ?? "";
                string help = "";
                try { help = el.Cached.HelpText ?? ""; } catch { }
                if (name.Length == 0) name = help;
                if (name.Length == 0) { try { name = el.Cached.AutomationId ?? ""; } catch { } }
                if (name.Length > 80) name = name.Substring(0, 77) + "...";
                string type = el.Cached.ControlType.ProgrammaticName.Replace("ControlType.", "");
                items.Add(new Dictionary<string, object> {
                    { "type", type }, { "name", name }, { "enabled", el.Cached.IsEnabled },
                    { "x", (int)Math.Round(r.Left) }, { "y", (int)Math.Round(r.Top) }, { "width", (int)Math.Round(r.Width) }, { "height", (int)Math.Round(r.Height) }
                });
            }
        }
        return new Dictionary<string, object> { { "window", WindowInfo(fg) }, { "elements", items }, { "total", total } };
    }
}
