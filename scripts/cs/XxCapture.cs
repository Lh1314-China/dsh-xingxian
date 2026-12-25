// 星弦 · XxCapture：屏幕/窗口截图、黑帧检测、缩放、标注、保存
// C# 5 语法；依赖 System.Drawing。

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

namespace Xx
{
    public sealed class CaptureInfo
    {
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public string Method;
        public bool BlankFrame;
        public double BlackRatio;
        public int UniqueSamples;
        public bool UsedPrintWindow;
    }

    public sealed class AnnotationBox
    {
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public string Label;
    }

    public sealed class OcrWordBox
    {
        public string Text;
        public double Left;
        public double Top;
        public double Right;
        public double Bottom;
    }

    public static class Capture
    {
        [DllImport("gdi32.dll")]
        private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, int rop);
        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        private const int SRCCOPY = 0x00CC0020;

        public static Bitmap CaptureScreenRect(int x, int y, int w, int h)
        {
            if (w <= 0 || h <= 0) throw new ArgumentException("capture rectangle must have positive size");
            if (w > 32000 || h > 32000) throw new ArgumentException("capture rectangle too large");
            Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            try
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                }
                return bmp;
            }
            catch
            {
                try
                {
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        IntPtr dst = g.GetHdc();
                        IntPtr src = GetDC(IntPtr.Zero);
                        try
                        {
                            bool ok = BitBlt(dst, 0, 0, w, h, src, x, y, SRCCOPY);
                            if (!ok) throw new InvalidOperationException("BitBlt failed");
                        }
                        finally
                        {
                            ReleaseDC(IntPtr.Zero, src);
                            g.ReleaseHdc(dst);
                        }
                    }
                    return bmp;
                }
                catch
                {
                    bmp.Dispose();
                    throw;
                }
            }
        }

        public static void Analyze(Bitmap bmp, out double blackRatio, out int uniqueSamples)
        {
            int w = bmp.Width, h = bmp.Height;
            int stepX = Math.Max(1, w / 48);
            int stepY = Math.Max(1, h / 48);
            int total = 0, dark = 0;
            Dictionary<int, int> uniq = new Dictionary<int, int>();
            for (int y = 0; y < h; y += stepY)
            {
                for (int x = 0; x < w; x += stepX)
                {
                    Color c = bmp.GetPixel(x, y);
                    total++;
                    int lum = (c.R * 299 + c.G * 587 + c.B * 114) / 1000;
                    if (lum < 8) dark++;
                    int key = (c.R << 16) | (c.G << 8) | c.B;
                    if (!uniq.ContainsKey(key)) uniq[key] = 1;
                }
            }
            blackRatio = total == 0 ? 0 : (double)dark / total;
            uniqueSamples = uniq.Count;
        }

        public static Bitmap CaptureWindow(IntPtr hwnd, out CaptureInfo info)
        {
            info = new CaptureInfo();
            info.Method = "printwindow";
            RECT r = Native.GetWindowBounds(hwnd);
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w <= 0 || h <= 0)
            {
                throw new InvalidOperationException("window has empty bounds (minimized or hidden)");
            }
            if (w > 16000 || h > 16000)
            {
                // 极端窗口：裁剪到虚拟屏幕范围
                w = Math.Min(w, 8192);
                h = Math.Min(h, 8192);
            }
            Bitmap bmp = null;
            bool printOk = false;
            try
            {
                bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        // PW_RENDERFULLCONTENT = 2
                        printOk = Native.PrintWindow(hwnd, hdc, 2);
                        if (!printOk) printOk = Native.PrintWindow(hwnd, hdc, 0);
                    }
                    finally { g.ReleaseHdc(hdc); }
                }
            }
            catch
            {
                printOk = false;
            }
            if (printOk && bmp != null)
            {
                double blackRatio; int uniq;
                Analyze(bmp, out blackRatio, out uniq);
                info.BlackRatio = blackRatio;
                info.UniqueSamples = uniq;
                bool blank = blackRatio > 0.985 || uniq <= 2 || blackRatio > 0.98;
                info.BlankFrame = blank;
                if (!blank)
                {
                    info.X = r.Left; info.Y = r.Top; info.Width = w; info.Height = h;
                    info.UsedPrintWindow = true;
                    info.Method = "printwindow";
                    return bmp;
                }
                bmp.Dispose();
                bmp = null;
            }
            // 回退：屏幕裁剪（与虚拟桌面求交）
            int vx = Native.VirtualScreenLeft();
            int vy = Native.VirtualScreenTop();
            int vw = Native.VirtualScreenWidth();
            int vh = Native.VirtualScreenHeight();
            int ix1 = Math.Max(r.Left, vx);
            int iy1 = Math.Max(r.Top, vy);
            int ix2 = Math.Min(r.Right, vx + vw);
            int iy2 = Math.Min(r.Bottom, vy + vh);
            if (ix2 <= ix1 || iy2 <= iy1)
            {
                throw new InvalidOperationException("window is outside the visible virtual desktop");
            }
            Bitmap screen = CaptureScreenRect(ix1, iy1, ix2 - ix1, iy2 - iy1);
            info.X = ix1; info.Y = iy1; info.Width = screen.Width; info.Height = screen.Height;
            info.UsedPrintWindow = false;
            info.Method = "screen-crop";
            double br; int uq;
            Analyze(screen, out br, out uq);
            info.BlackRatio = br; info.UniqueSamples = uq;
            info.BlankFrame = br > 0.985 || uq <= 2;
            return screen;
        }

        public static Bitmap CropBitmap(Bitmap src, int left, int top, int width, int height)
        {
            left = Math.Max(0, Math.Min(src.Width - 1, left));
            top = Math.Max(0, Math.Min(src.Height - 1, top));
            width = Math.Max(1, Math.Min(width, src.Width - left));
            height = Math.Max(1, Math.Min(height, src.Height - top));
            Rectangle rect = new Rectangle(left, top, width, height);
            return src.Clone(rect, src.PixelFormat);
        }

        public static Bitmap ResizeBitmap(Bitmap src, int maxWidth, double zoom, bool precise)
        {
            double factor = 1.0;
            if (zoom > 1.0) factor = zoom;
            if (maxWidth > 0 && src.Width * factor > maxWidth) factor = (double)maxWidth / src.Width;
            if (Math.Abs(factor - 1.0) < 0.001) return new Bitmap(src);
            int nw = Math.Max(1, (int)Math.Round(src.Width * factor));
            int nh = Math.Max(1, (int)Math.Round(src.Height * factor));
            if (nw > 16000) { nh = Math.Max(1, (int)(nh * (16000.0 / nw))); nw = 16000; }
            if (nh > 16000) { nw = Math.Max(1, (int)(nw * (16000.0 / nh))); nh = 16000; }
            Bitmap dst = new Bitmap(nw, nh, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.InterpolationMode = precise ? InterpolationMode.HighQualityBicubic : InterpolationMode.HighQualityBilinear;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.DrawImage(src, new Rectangle(0, 0, nw, nh), new Rectangle(0, 0, src.Width, src.Height), GraphicsUnit.Pixel);
            }
            return dst;
        }

        public static Bitmap Annotate(Bitmap src, List<AnnotationBox> boxes, int originX, int originY, float scale)
        {
            Bitmap dst = new Bitmap(src);
            using (Graphics g = Graphics.FromImage(dst))
            using (Pen pen = new Pen(Color.FromArgb(235, 40, 140, 255), 2f))
            using (SolidBrush bg = new SolidBrush(Color.FromArgb(200, 15, 23, 42)))
            using (SolidBrush fg = new SolidBrush(Color.White))
            using (Font font = new Font("Consolas", Math.Max(9f, 11f), FontStyle.Bold))
            {
                g.SmoothingMode = SmoothingMode.None;
                foreach (AnnotationBox b in boxes)
                {
                    float bx = (float)(b.X - originX) * scale;
                    float by = (float)(b.Y - originY) * scale;
                    float bw = (float)b.Width * scale;
                    float bh = (float)b.Height * scale;
                    if (bw < 2 || bh < 2) continue;
                    if (bx > dst.Width || by > dst.Height || bx + bw < 0 || by + bh < 0) continue;
                    g.DrawRectangle(pen, bx, by, bw, bh);
                    string label = b.Label ?? "";
                    SizeF size = g.MeasureString(label, font);
                    float lx = Math.Max(0, bx);
                    float ly = Math.Max(0, by - size.Height - 1);
                    g.FillRectangle(bg, lx, ly, size.Width + 2, size.Height + 1);
                    g.DrawString(label, font, fg, lx + 1, ly);
                }
            }
            return dst;
        }

        public static void SaveBitmap(Bitmap bmp, string path, string format, int quality)
        {
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            if (format == "jpeg" || format == "jpg")
            {
                ImageCodecInfo codec = null;
                ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
                foreach (ImageCodecInfo c in codecs) if (c.MimeType == "image/jpeg") codec = c;
                EncoderParameters ep = new EncoderParameters(1);
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(1, Math.Min(100, quality)));
                bmp.Save(path, codec, ep);
            }
            else
            {
                bmp.Save(path, ImageFormat.Png);
            }
        }

        public static bool CheckOcclusion(IntPtr targetHwnd, int x, int y, out long coveringHwnd, out string coveringTitle, out string coveringProcess)
        {
            coveringHwnd = 0; coveringTitle = ""; coveringProcess = "";
            try
            {
                IntPtr rootAt = Native.RootWindowAt(x, y);
                IntPtr targetRoot = Native.GetAncestor(targetHwnd, Native.GA_ROOT);
                if (targetRoot == IntPtr.Zero) targetRoot = targetHwnd;
                if (rootAt == targetRoot) return true;
                coveringHwnd = rootAt.ToInt64();
                if (rootAt != IntPtr.Zero)
                {
                    coveringTitle = Native.GetWindowTitle(rootAt);
                    uint pid;
                    Native.GetWindowThreadProcessId(rootAt, out pid);
                    coveringProcess = Native.GetProcessName(pid);
                }
                return false;
            }
            catch { return true; }
        }
    }
}