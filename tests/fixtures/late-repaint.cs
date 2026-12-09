// Late-repaint fixture for the effect check (plan step 5b): a window that reacts to a click only after a delay,
// like a slow app. Usage: late-repaint.exe [delay_ms=450] [pixels|uia|none]
//   none:   nothing changes (control case)
//   pixels: a big panel changes colour (no UIA change)
//   uia:    a label's text changes (tiny pixel change, visible to UIA)
// Title "FWC Late Repaint <delay> <mode>". Each click toggles the state once the delay has passed.
using System;
using System.Drawing;
using System.Windows.Forms;

internal static class LateRepaint
{
    [STAThread]
    private static void Main(string[] args)
    {
        int delay = args.Length > 0 ? int.Parse(args[0]) : 450;
        string mode = args.Length > 1 ? args[1] : "pixels";
        Application.EnableVisualStyles();
        var form = new Form { Text = "FWC Late Repaint " + delay + " " + mode, Width = 600, Height = 500, BackColor = Color.White, ShowInTaskbar = true };
        var panel = new Panel { Left = 20, Top = 60, Width = 540, Height = 360, BackColor = Color.LightGray };
        var label = new Label { Left = 20, Top = 20, Width = 300, Height = 24, Text = "clicks: 0", AccessibleName = "clicks: 0" };
        form.Controls.Add(panel);
        form.Controls.Add(label);
        int clicks = 0;
        MouseEventHandler onDown = (s, e) =>
        {
            var t = new Timer { Interval = Math.Max(1, delay) };
            t.Tick += (s2, e2) =>
            {
                t.Stop();
                t.Dispose();
                clicks++;
                if (mode == "none") return; // a click that does nothing: no_change must stay with no late note
                if (mode == "uia") { label.Text = "clicks: " + clicks; label.AccessibleName = label.Text; }
                else panel.BackColor = panel.BackColor == Color.LightGray ? Color.DarkSlateBlue : Color.LightGray;
            };
            t.Start();
        };
        form.MouseDown += onDown;
        panel.MouseDown += onDown;
        Application.Run(form);
    }
}
