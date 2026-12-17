// Canvas fixture for win_act's after picture: one painted surface with nothing useful in its UI tree, like a game.
// A magenta target sits somewhere on it; a left click inside it counts as a hit and moves it. Title: "FWC Canvas hits=N misses=M".
// Usage: canvas-target.exe [still|animate]
//   animate: the background repaints nonstop (the picture must still come back)
//   A right click opens a modal dialog "FWC Canvas Dialog".
// canvas-target.exe --find <image>: prints "x y" (centre of the magenta area) or "none", so the test can read a
// picture the way an agent would.
using System;
using System.Drawing;
using System.Windows.Forms;

internal sealed class Canvas : Form
{
    private static readonly Point[] Spots = { new Point(700, 500), new Point(90, 610), new Point(1010, 80), new Point(430, 330), new Point(1100, 690), new Point(40, 40) };
    private const int Size_ = 26;
    private int hits, misses, frame;

    private Canvas(bool animate)
    {
        ClientSize = new Size(1150, 740);
        DoubleBuffered = true;
        Retitle();
        if (animate)
        {
            var t = new Timer { Interval = 15 };
            t.Tick += (s, e) => { frame++; Invalidate(); };
            t.Start();
        }
    }

    private void Retitle() { Text = "FWC Canvas hits=" + hits + " misses=" + misses; }
    private Rectangle Target { get { return new Rectangle(Spots[hits % Spots.Length], new Size(Size_, Size_)); } }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.Clear(frame % 2 == 0 ? Color.White : Color.LightGreen);
        for (int x = 0; x < ClientSize.Width; x += 100) e.Graphics.DrawLine(Pens.Gray, x, 0, x, ClientSize.Height);
        e.Graphics.FillRectangle(Brushes.Magenta, Target);
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        if (e.Button == MouseButtons.Right)
        {
            BeginInvoke((Action)(() =>
            {
                using (var d = new Form { Text = "FWC Canvas Dialog", ClientSize = new Size(360, 200), BackColor = Color.Magenta, StartPosition = FormStartPosition.CenterParent })
                    d.ShowDialog(this);
            }));
            return;
        }
        if (Target.Contains(e.Location)) hits++; else misses++;
        Retitle();
        Invalidate();
    }

    // No activation: the test window must not take the user's focus.
    protected override bool ShowWithoutActivation { get { return true; } }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--find") { Console.WriteLine(Find(args[1])); return 0; }
        Application.Run(new Canvas(args.Length > 0 && args[0] == "animate"));
        return 0;
    }

    private static string Find(string file)
    {
        using (var b = new Bitmap(file))
        {
            long sx = 0, sy = 0, n = 0;
            for (int y = 0; y < b.Height; y++)
                for (int x = 0; x < b.Width; x++)
                {
                    Color c = b.GetPixel(x, y);
                    if (c.R > 190 && c.B > 190 && c.G < 90) { sx += x; sy += y; n++; }
                }
            return n == 0 ? "none" : sx / n + " " + sy / n + " " + n;
        }
    }
}
