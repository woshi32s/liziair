param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('attach', 'resize', 'detach', 'refresh')]
  [string]$Action,
  [string]$Hwnd = '0',
  [int]$X = 0,
  [int]$Y = 0,
  [int]$W = 0,
  [int]$H = 0
)

$ErrorActionPreference = 'Stop'

$csharp = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class LiziWallpaperWin32
{
    public const int GWL_STYLE = -16;
    public const int GWL_EXSTYLE = -20;

    public const long WS_POPUP = 0x80000000L;
    public const long WS_CHILD = 0x40000000L;
    public const long WS_VISIBLE = 0x10000000L;
    public const long WS_CAPTION = 0x00C00000L;
    public const long WS_THICKFRAME = 0x00040000L;
    public const long WS_MINIMIZEBOX = 0x00020000L;
    public const long WS_MAXIMIZEBOX = 0x00010000L;
    public const long WS_SYSMENU = 0x00080000L;

    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public const long WS_EX_APPWINDOW = 0x00040000L;
    public const long WS_EX_NOACTIVATE = 0x08000000L;

    public const uint SWP_NOZORDER = 0x0004;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_FRAMECHANGED = 0x0020;
    public const uint SWP_SHOWWINDOW = 0x0040;

    public const int SW_HIDE = 0;

    public const uint RDW_INVALIDATE = 0x0001;
    public const uint RDW_ERASE = 0x0004;
    public const uint RDW_ALLCHILDREN = 0x0080;
    public const uint RDW_UPDATENOW = 0x0100;

    public const uint SPI_SETDESKWALLPAPER = 0x0014;
    public const uint SPI_GETDESKWALLPAPER = 0x0073;
    public const uint SPIF_SENDCHANGE = 0x0002;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr FindWindowW(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr FindWindowExW(IntPtr hWndParent, IntPtr hWndChildAfter, string lpszClass, string lpszWindow);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr SendMessageTimeoutW(
        IntPtr hWnd,
        uint Msg,
        IntPtr wParam,
        IntPtr lParam,
        uint fuFlags,
        uint uTimeout,
        out IntPtr lpdwResult);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW", SetLastError = true)]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW", SetLastError = true)]
    private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetWindowPos(
        IntPtr hWnd,
        IntPtr hWndInsertAfter,
        int X,
        int Y,
        int cx,
        int cy,
        uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool RedrawWindow(IntPtr hWnd, IntPtr lprcUpdate, IntPtr hrgnUpdate, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, StringBuilder pvParam, uint fWinIni);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, string pvParam, uint fWinIni);

    public static IntPtr ParseHwnd(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return IntPtr.Zero;
        string s = raw.Trim();
        ulong u;
        if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
        {
            u = Convert.ToUInt64(s.Substring(2), 16);
        }
        else
        {
            u = ulong.Parse(s);
        }
        if (IntPtr.Size == 8) return new IntPtr(unchecked((long)u));
        return new IntPtr(unchecked((int)u));
    }

    public static string FormatHwnd(IntPtr h)
    {
        if (IntPtr.Size == 8) return unchecked((ulong)h.ToInt64()).ToString();
        return unchecked((uint)h.ToInt32()).ToString();
    }

    public static long GetWindowLongPtrSafe(IntPtr hWnd, int nIndex)
    {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, nIndex).ToInt64();
        return (long)(uint)GetWindowLong32(hWnd, nIndex);
    }

    public static IntPtr SetWindowLongPtrSafe(IntPtr hWnd, int nIndex, long newValue)
    {
        if (IntPtr.Size == 8) return SetWindowLongPtr64(hWnd, nIndex, new IntPtr(newValue));
        return new IntPtr(SetWindowLong32(hWnd, nIndex, unchecked((int)newValue)));
    }

    public class AttachResult
    {
        public bool Ok;
        public string Mode;
        public string Parent;
        public int RelX;
        public int RelY;
        public string Error;
    }

    public static AttachResult Attach(string hwndStr, int x, int y, int w, int h)
    {
        AttachResult res = new AttachResult();
        IntPtr child = ParseHwnd(hwndStr);
        if (child == IntPtr.Zero || !IsWindow(child))
        {
            res.Ok = false;
            res.Error = "Invalid child HWND";
            return res;
        }

        IntPtr progman = FindWindowW("Progman", null);
        if (progman == IntPtr.Zero)
        {
            res.Ok = false;
            res.Error = "Progman window not found";
            return res;
        }

        IntPtr dummy;
        SendMessageTimeoutW(progman, 0x052C, new IntPtr(0x0D), new IntPtr(0x01), 0, 1000, out dummy);
        SendMessageTimeoutW(progman, 0x052C, IntPtr.Zero, IntPtr.Zero, 0, 1000, out dummy);

        IntPtr parent = IntPtr.Zero;
        IntPtr insertAfter = IntPtr.Zero;
        string mode = "progman-fallback";

        // Path A (Win10 / Win11 <=23H2): WorkerW behind top-level DefView host
        IntPtr defParent = IntPtr.Zero;
        EnumWindows(delegate(IntPtr topHandle, IntPtr lParam)
        {
            IntPtr shellView = FindWindowExW(topHandle, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (shellView != IntPtr.Zero)
            {
                defParent = topHandle;
                return false;
            }
            return true;
        }, IntPtr.Zero);

        if (defParent != IntPtr.Zero && defParent != progman)
        {
            IntPtr workerW = FindWindowExW(IntPtr.Zero, defParent, "WorkerW", null);
            if (workerW != IntPtr.Zero)
            {
                parent = workerW;
                insertAfter = IntPtr.Zero;
                mode = "workerw-classic";
            }
        }

        // Path B (Win11 24H2): DefView is a child of Progman; insert directly behind DefView
        if (parent == IntPtr.Zero)
        {
            IntPtr defView = FindWindowExW(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (defView != IntPtr.Zero)
            {
                IntPtr childWorker = FindWindowExW(progman, defView, "WorkerW", null);
                if (childWorker == IntPtr.Zero)
                {
                    childWorker = FindWindowExW(progman, IntPtr.Zero, "WorkerW", null);
                }
                parent = progman;
                insertAfter = defView;
                mode = childWorker != IntPtr.Zero ? "progman-24h2-workerw" : "progman-24h2";
            }
        }

        // Fallback: attach to Progman directly
        if (parent == IntPtr.Zero)
        {
            parent = progman;
            insertAfter = IntPtr.Zero;
            mode = "progman-fallback";
        }

        long stripStyle = WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU;
        long style = GetWindowLongPtrSafe(child, GWL_STYLE);
        style = (style & ~stripStyle) | WS_CHILD | WS_VISIBLE;
        SetWindowLongPtrSafe(child, GWL_STYLE, style);

        long exStyle = GetWindowLongPtrSafe(child, GWL_EXSTYLE);
        exStyle = (exStyle & ~WS_EX_APPWINDOW) | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
        SetWindowLongPtrSafe(child, GWL_EXSTYLE, exStyle);

        RECT pr;
        if (!GetWindowRect(parent, out pr))
        {
            pr = new RECT();
        }
        int relX = x - pr.Left;
        int relY = y - pr.Top;

        SetParent(child, parent);
        SetWindowPos(
            child,
            insertAfter,
            relX,
            relY,
            w,
            h,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);

        res.Ok = true;
        res.Mode = mode;
        res.Parent = FormatHwnd(parent);
        res.RelX = relX;
        res.RelY = relY;
        return res;
    }

    public static AttachResult Resize(string hwndStr, int x, int y, int w, int h)
    {
        AttachResult res = new AttachResult();
        IntPtr child = ParseHwnd(hwndStr);
        if (child == IntPtr.Zero || !IsWindow(child))
        {
            res.Ok = false;
            res.Error = "Invalid child HWND";
            return res;
        }

        IntPtr parent = GetParent(child);
        if (parent == IntPtr.Zero)
        {
            parent = FindWindowW("Progman", null);
        }

        RECT pr;
        if (parent == IntPtr.Zero || !GetWindowRect(parent, out pr))
        {
            pr = new RECT();
        }
        int relX = x - pr.Left;
        int relY = y - pr.Top;

        SetWindowPos(
            child,
            IntPtr.Zero,
            relX,
            relY,
            w,
            h,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);

        res.Ok = true;
        res.Mode = "resize";
        res.Parent = FormatHwnd(parent);
        res.RelX = relX;
        res.RelY = relY;
        return res;
    }

    public static void RefreshDesktop()
    {
        // Safely read current wallpaper path and re-apply only if non-empty (NEVER pass null)
        StringBuilder sb = new StringBuilder(260);
        if (SystemParametersInfoW(SPI_GETDESKWALLPAPER, (uint)sb.Capacity, sb, 0))
        {
            string wpPath = sb.ToString().Trim('\0', ' ');
            if (!string.IsNullOrEmpty(wpPath))
            {
                SystemParametersInfoW(SPI_SETDESKWALLPAPER, 0, wpPath, SPIF_SENDCHANGE);
            }
        }

        uint rdwFlags = RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW;
        IntPtr progman = FindWindowW("Progman", null);
        if (progman != IntPtr.Zero)
        {
            RedrawWindow(progman, IntPtr.Zero, IntPtr.Zero, rdwFlags);
            IntPtr childWorker = IntPtr.Zero;
            while (true)
            {
                childWorker = FindWindowExW(progman, childWorker, "WorkerW", null);
                if (childWorker == IntPtr.Zero) break;
                RedrawWindow(childWorker, IntPtr.Zero, IntPtr.Zero, rdwFlags);
            }
        }

        IntPtr topWorker = IntPtr.Zero;
        while (true)
        {
            topWorker = FindWindowExW(IntPtr.Zero, topWorker, "WorkerW", null);
            if (topWorker == IntPtr.Zero) break;
            RedrawWindow(topWorker, IntPtr.Zero, IntPtr.Zero, rdwFlags);
        }
    }

    public static AttachResult Detach(string hwndStr)
    {
        AttachResult res = new AttachResult();
        IntPtr child = ParseHwnd(hwndStr);
        if (child != IntPtr.Zero && IsWindow(child))
        {
            SetParent(child, IntPtr.Zero);
            ShowWindow(child, SW_HIDE);
        }
        RefreshDesktop();
        res.Ok = true;
        res.Mode = "detach";
        res.Parent = "0";
        res.RelX = 0;
        res.RelY = 0;
        return res;
    }
}
'@

try {
  if (-not ([System.Management.Automation.PSTypeName]'LiziWallpaperWin32').Type) {
    Add-Type -TypeDefinition $csharp -Language CSharp
  }

  switch ($Action) {
    'attach' {
      $r = [LiziWallpaperWin32]::Attach($Hwnd, $X, $Y, $W, $H)
      if (-not $r.Ok) {
        [PSCustomObject]@{ ok = $false; error = $r.Error } | ConvertTo-Json -Compress
        exit 1
      }
      [PSCustomObject]@{
        ok     = $true
        mode   = $r.Mode
        parent = $r.Parent
        relX   = $r.RelX
        relY   = $r.RelY
      } | ConvertTo-Json -Compress
    }
    'resize' {
      $r = [LiziWallpaperWin32]::Resize($Hwnd, $X, $Y, $W, $H)
      if (-not $r.Ok) {
        [PSCustomObject]@{ ok = $false; error = $r.Error } | ConvertTo-Json -Compress
        exit 1
      }
      [PSCustomObject]@{
        ok     = $true
        mode   = $r.Mode
        parent = $r.Parent
        relX   = $r.RelX
        relY   = $r.RelY
      } | ConvertTo-Json -Compress
    }
    'detach' {
      $r = [LiziWallpaperWin32]::Detach($Hwnd)
      [PSCustomObject]@{
        ok   = $true
        mode = $r.Mode
      } | ConvertTo-Json -Compress
    }
    'refresh' {
      [LiziWallpaperWin32]::RefreshDesktop()
      [PSCustomObject]@{
        ok   = $true
        mode = 'refresh'
      } | ConvertTo-Json -Compress
    }
  }
} catch {
  $msg = if ($_.Exception -and $_.Exception.Message) { $_.Exception.Message } else { [string]$_ }
  [PSCustomObject]@{ ok = $false; error = $msg } | ConvertTo-Json -Compress
  exit 1
}
