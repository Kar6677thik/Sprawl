using System.Globalization;
using System.Text;

namespace Sprawl.Domain;

/// <summary>
/// Orthogonal edge routing that goes around shapes, for diagrams: the server's port of the app's router (canvas/route.ts),
/// so a drawing made here bends where the app's does. The search runs over a sparse grid built only from the lines that
/// matter (each shape's sides pushed out by a margin, the channels between shapes, and the ports). A* finds the cheapest
/// path where every bend costs extra; lanes another edge already uses cost extra too, so parallel edges spread into their
/// own channels; what still overlaps is nudged apart. Pure and deterministic.
/// </summary>
public static class OrthogonalRouter
{
    /// <summary>Past this many shapes a diagram keeps the simple edges.</summary>
    public const int MaxRoutedShapes = 400;

    /// <summary>
    /// Grid cells times shapes allowed before giving up: building the grid tests every cell against every shape, and scattered
    /// (unaligned) shapes make a grid of millions of cells. Laid-out diagrams sit on few lines and stay far below this.
    /// Past it, no edge is routed and callers draw their plain edges.
    /// </summary>
    public const long MaxGridWork = 40_000_000;

    public enum Side { Top, Right, Bottom, Left }
    public enum Flow { None, Down, Right }

    public readonly record struct Rect(double X, double Y, double W, double H);
    public readonly record struct Point(double X, double Y);
    public sealed record Request(string Id, string Source, string Target);

    /// <summary>A routed edge: its corners from port to port, and where its label goes (the middle of the longest inner run).</summary>
    public sealed class Route(List<Point> points, Side sourceSide, Side targetSide)
    {
        public List<Point> Points { get; } = points;
        public Point Label { get; set; }
        public Side SourceSide { get; } = sourceSide;
        public Side TargetSide { get; } = targetSide;
    }

    /// <param name="Margin">Room kept between a line and any shape it passes.</param>
    /// <param name="Bend">What one bend costs, in pixels of length.</param>
    /// <param name="Flow">Preferred direction of flow: ports facing it are cheaper.</param>
    /// <param name="Spacing">Distance between edges nudged apart.</param>
    /// <param name="Pointy">Shapes whose ports stay at the middle of a side (a diamond's tip, a circle's edge).</param>
    public sealed record Options(double Margin = 16, double Bend = 48, Flow Flow = Flow.None, double Spacing = 7, IReadOnlySet<string>? Pointy = null);

    private static readonly Side[] Sides = [Side.Top, Side.Right, Side.Bottom, Side.Left];

    private static Point Dir(Side side) => side switch
    {
        Side.Top => new(0, -1),
        Side.Right => new(1, 0),
        Side.Bottom => new(0, 1),
        _ => new(-1, 0)
    };

    public static Point PortOf(Rect r, Side side) => side switch
    {
        Side.Top => new(r.X + r.W / 2, r.Y),
        Side.Bottom => new(r.X + r.W / 2, r.Y + r.H),
        Side.Left => new(r.X, r.Y + r.H / 2),
        _ => new(r.X + r.W, r.Y + r.H / 2)
    };

    /// <summary>Routes every request around every shape (the ends included), in request order. Unroutable requests are left out.</summary>
    public static IReadOnlyDictionary<string, Route> RouteAll(IReadOnlyDictionary<string, Rect> shapes, IReadOnlyList<Request> requests, Options? options = null)
    {
        options ??= new Options();
        var margin = options.Margin;
        var bend = options.Bend;
        var routes = new List<(string Id, Route Route)>();
        var rects = shapes.Values.ToList();
        if (rects.Count == 0 || requests.Count == 0) return new Dictionary<string, Route>(StringComparer.Ordinal);

        // The grid: shape sides pushed out by the margin, channel centres between neighbouring shapes, ports, and a frame.
        var xsSet = new HashSet<double>();
        var ysSet = new HashSet<double>();
        foreach (var r in rects)
        {
            xsSet.Add(r.X - margin); xsSet.Add(r.X + r.W + margin); xsSet.Add(r.X + r.W / 2);
            ysSet.Add(r.Y - margin); ysSet.Add(r.Y + r.H + margin); ysSet.Add(r.Y + r.H / 2);
        }
        void Channels(HashSet<double> set)
        {
            var sorted = set.Order().ToList();
            for (var i = 0; i + 1 < sorted.Count; i++) if (sorted[i + 1] - sorted[i] > margin * 2) set.Add((sorted[i] + sorted[i + 1]) / 2);
        }
        Channels(xsSet); Channels(ysSet);
        xsSet.Add(rects.Min(r => r.X) - margin * 3); xsSet.Add(rects.Max(r => r.X + r.W) + margin * 3);
        ysSet.Add(rects.Min(r => r.Y) - margin * 3); ysSet.Add(rects.Max(r => r.Y + r.H) + margin * 3);
        var xs = xsSet.Select(Round).Distinct().Order().ToArray();
        var ys = ysSet.Select(Round).Distinct().Order().ToArray();
        int nx = xs.Length, ny = ys.Length;
        if ((long)nx * ny * rects.Count > MaxGridWork) return new Dictionary<string, Route>(StringComparer.Ordinal);
        bool Inside(double x, double y)
        {
            foreach (var r in rects)
                if (x > r.X - margin + 1 && x < r.X + r.W + margin - 1 && y > r.Y - margin + 1 && y < r.Y + r.H + margin - 1) return true;
            return false;
        }
        // Moves along a grid line between neighbouring coordinates: blocked when the stretch runs through a shape.
        var openH = new bool[nx * ny]; // from (i, j) to (i+1, j)
        var openV = new bool[nx * ny]; // from (i, j) to (i, j+1)
        var free = new bool[nx * ny];
        for (var j = 0; j < ny; j++)
            for (var i = 0; i < nx; i++)
            {
                var k = j * nx + i;
                free[k] = !Inside(xs[i], ys[j]);
                if (i + 1 < nx) openH[k] = !Inside((xs[i] + xs[i + 1]) / 2, ys[j]) && free[k];
                if (j + 1 < ny) openV[k] = !Inside(xs[i], (ys[j] + ys[j + 1]) / 2) && free[k];
            }
        for (var j = 0; j < ny; j++)
            for (var i = 0; i < nx; i++)
            {
                var k = j * nx + i;
                if (i + 1 < nx && !free[k + 1]) openH[k] = false;
                if (j + 1 < ny && !free[k + nx]) openV[k] = false;
            }
        var used = new Dictionary<int, int>(); // lane use: (k * 2 + axis) → count

        foreach (var request in requests)
        {
            if (!shapes.TryGetValue(request.Source, out var a) || !shapes.TryGetValue(request.Target, out var b) || request.Source == request.Target) continue;
            var route = Search(a, b);
            if (route is null) continue;
            routes.Add((request.Id, route));
            // Mark the lanes it took.
            for (var s = 0; s + 1 < route.Points.Count; s++)
            {
                Point p = route.Points[s], q = route.Points[s + 1];
                if (p.Y == q.Y)
                {
                    var j = Array.BinarySearch(ys, p.Y); if (j < 0) continue;
                    var (lo, hi) = p.X < q.X ? (p.X, q.X) : (q.X, p.X);
                    for (var i = 0; i + 1 < nx; i++) if (xs[i] >= lo && xs[i + 1] <= hi) Use((j * nx + i) * 2);
                }
                else
                {
                    var i = Array.BinarySearch(xs, p.X); if (i < 0) continue;
                    var (lo, hi) = p.Y < q.Y ? (p.Y, q.Y) : (q.Y, p.Y);
                    for (var j = 0; j + 1 < ny; j++) if (ys[j] >= lo && ys[j + 1] <= hi) Use((j * nx + i) * 2 + 1);
                }
            }
        }
        var byId = new Dictionary<string, Route>(StringComparer.Ordinal);
        foreach (var (id, route) in routes) byId[id] = route;
        SpreadPorts(shapes, requests, byId, options.Pointy ?? new HashSet<string>());
        Nudge(routes, options.Spacing);
        foreach (var (_, route) in routes) route.Label = LabelPoint(route.Points);
        return byId;

        void Use(int lane) => used[lane] = used.GetValueOrDefault(lane) + 1;

        double SideCost(Rect from, Rect to, Side side, bool leaving)
        {
            double dx = to.X + to.W / 2 - (from.X + from.W / 2), dy = to.Y + to.H / 2 - (from.Y + from.H / 2);
            var d = Dir(side);
            var along = d.X * dx + d.Y * dy;
            double cost = along > 0 ? 0 : along == 0 ? 30 : 90;
            // Diagrams read in one direction: leaving with the flow and arriving with it is cheaper.
            if (options.Flow != Flow.None)
            {
                var wanted = options.Flow == Flow.Down ? (leaving ? Side.Bottom : Side.Top) : (leaving ? Side.Right : Side.Left);
                if (side != wanted) cost += 18;
            }
            return cost;
        }

        Route? Search(Rect a, Rect b)
        {
            // States: grid point × heading. Start from each side's stub, end at each of the target's stubs.
            var states = nx * ny * 4;
            var best = new double[states];
            Array.Fill(best, double.PositiveInfinity);
            var prev = new int[states];
            Array.Fill(prev, -1);
            var startSide = new int[states];
            Array.Fill(startSide, -1);
            var heap = new Heap();
            var goals = new Dictionary<int, (Side Side, double Cost)>();
            var goalPoints = new List<Point>();
            foreach (var side in Sides)
            {
                var (i, j) = Stub(b, side);
                if (i < 0 || j < 0 || !free[j * nx + i]) continue;
                goals[j * nx + i] = (side, SideCost(b, a, side, false));
                goalPoints.Add(new(xs[i], ys[j]));
            }
            if (goals.Count == 0) return null;
            double H(int k)
            {
                double x = xs[k % nx], y = ys[k / nx], m = double.PositiveInfinity;
                foreach (var g in goalPoints) m = Math.Min(m, Math.Abs(g.X - x) + Math.Abs(g.Y - y));
                return m;
            }
            for (var s = 0; s < 4; s++)
            {
                var (i, j) = Stub(a, Sides[s]);
                if (i < 0 || j < 0 || !free[j * nx + i]) continue;
                var state = (j * nx + i) * 4 + s;
                var cost = margin + SideCost(a, b, Sides[s], true);
                if (cost < best[state]) { best[state] = cost; startSide[state] = s; heap.Push(state, cost + H(j * nx + i)); }
            }
            int found = -1;
            var foundCost = double.PositiveInfinity;
            while (heap.Count > 0)
            {
                var (state, f) = heap.Pop();
                if (f >= foundCost) break;
                var g = best[state];
                int k = state >> 2, heading = state & 3;
                if (goals.TryGetValue(k, out var goal))
                {
                    // Arriving at a stub means turning into the target: the final heading must point into it.
                    var into = (int)Opposite(goal.Side);
                    var total = g + goal.Cost + margin + (heading == into ? 0 : bend);
                    if (total < foundCost) { foundCost = total; found = state; }
                }
                int i = k % nx, j = k / nx;
                for (var dir = 0; dir < 4; dir++)
                {
                    if (dir == (heading + 2) % 4) continue; // never reverse
                    int ni = i, nj = j, lane;
                    bool open;
                    if (dir == 0) { nj = j - 1; open = nj >= 0 && openV[nj * nx + i]; lane = (nj * nx + i) * 2 + 1; }
                    else if (dir == 1) { ni = i + 1; open = ni < nx && openH[j * nx + i]; lane = (j * nx + i) * 2; }
                    else if (dir == 2) { nj = j + 1; open = nj < ny && openV[j * nx + i]; lane = (j * nx + i) * 2 + 1; }
                    else { ni = i - 1; open = ni >= 0 && openH[j * nx + ni]; lane = (j * nx + ni) * 2; }
                    if (!open) continue;
                    var nk = nj * nx + ni;
                    var length = Math.Abs(xs[ni] - xs[i]) + Math.Abs(ys[nj] - ys[j]);
                    var crowd = used.GetValueOrDefault(lane) * (length * 0.6 + 14);
                    var cost = g + length + crowd + (dir == heading ? 0 : bend);
                    var next = nk * 4 + dir;
                    if (cost < best[next]) { best[next] = cost; prev[next] = state; startSide[next] = startSide[state]; heap.Push(next, cost + H(nk)); }
                }
            }
            if (found < 0) return null;
            var cells = new List<int>();
            for (var s = found; s >= 0; s = prev[s]) cells.Add(s >> 2);
            cells.Reverse();
            var sSide = Sides[startSide[found]];
            var tSide = goals[found >> 2].Side;
            var points = new List<Point> { PortOf(a, sSide) };
            points.AddRange(cells.Select(c => new Point(xs[c % nx], ys[c / nx])));
            points.Add(PortOf(b, tSide));
            return new Route(Simplify(points), sSide, tSide);
        }

        (int I, int J) Stub(Rect r, Side side)
        {
            var port = PortOf(r, side);
            var d = Dir(side);
            int i = Array.BinarySearch(xs, Round(port.X + d.X * margin)), j = Array.BinarySearch(ys, Round(port.Y + d.Y * margin));
            return (i < 0 ? -1 : i, j < 0 ? -1 : j);
        }
    }

    /// <summary>
    /// Several edges leaving (or entering) the same side of a box get their own ports along it, ordered by where they head,
    /// so they fan out instead of piling onto one point. Straight two-point routes and pointy shapes keep the middle.
    /// </summary>
    public static void SpreadPorts(IReadOnlyDictionary<string, Rect> shapes, IReadOnlyList<Request> requests, IReadOnlyDictionary<string, Route> routes, IReadOnlySet<string> pointy)
    {
        var keys = new List<(string Shape, Side Side)>();
        var bySide = new Dictionary<(string Shape, Side Side), List<(string Id, bool Start, double Toward)>>();
        foreach (var request in requests)
        {
            if (!routes.TryGetValue(request.Id, out var route) || route.Points.Count < 3) continue;
            (string Shape, Side Side, bool Start, Point Other)[] ends =
            [
                (request.Source, route.SourceSide, true, route.Points[^1]),
                (request.Target, route.TargetSide, false, route.Points[0]),
            ];
            foreach (var (shape, side, start, other) in ends)
            {
                if (pointy.Contains(shape)) continue;
                var key = (shape, side);
                if (!bySide.TryGetValue(key, out var list)) { bySide[key] = list = []; keys.Add(key); }
                list.Add((request.Id, start, side is Side.Top or Side.Bottom ? other.X : other.Y));
            }
        }
        foreach (var key in keys)
        {
            var ends = bySide[key];
            if (ends.Count < 2) continue;
            var rect = shapes[key.Shape];
            var horizontal = key.Side is Side.Top or Side.Bottom;
            var span = horizontal ? rect.W : rect.H;
            var origin = horizontal ? rect.X : rect.Y;
            var ordered = ends.OrderBy(e => e.Toward).ThenBy(e => e.Id, StringComparer.Ordinal).ToList();
            for (var i = 0; i < ordered.Count; i++)
            {
                var position = Round(origin + span * (i + 1) / (ordered.Count + 1));
                var points = routes[ordered[i].Id].Points;
                // Move the end point and its neighbour together: the first (last) run stays perpendicular to the side.
                var (p, q) = ordered[i].Start ? (0, 1) : (points.Count - 1, points.Count - 2);
                if (horizontal) { points[p] = points[p] with { X = position }; points[q] = points[q] with { X = position }; }
                else { points[p] = points[p] with { Y = position }; points[q] = points[q] with { Y = position }; }
            }
        }
    }

    private static Side Opposite(Side side) => side switch
    {
        Side.Top => Side.Bottom,
        Side.Bottom => Side.Top,
        Side.Left => Side.Right,
        _ => Side.Left
    };

    /// <summary>To the nearest half pixel, halves rounding up (as the app's Math.round does).</summary>
    private static double Round(double v) => Math.Floor(v * 2 + 0.5) / 2;

    /// <summary>Drop repeated points and merge straight runs.</summary>
    public static List<Point> Simplify(IEnumerable<Point> points)
    {
        var output = new List<Point>();
        foreach (var p in points)
        {
            if (output.Count > 0 && output[^1] == p) continue;
            output.Add(p);
            while (output.Count >= 3)
            {
                Point a = output[^3], b = output[^2], c = output[^1];
                if ((a.X == b.X && b.X == c.X) || (a.Y == b.Y && b.Y == c.Y)) output.RemoveAt(output.Count - 2); else break;
            }
        }
        return output;
    }

    /// <summary>
    /// Inner runs of different edges that lie on the same line and overlap are spread apart, centred on the line. The first
    /// and last runs stay put: they are where an edge meets its shape, and moving them would leave the line short of it.
    /// </summary>
    public static void Nudge(IReadOnlyList<(string Id, Route Route)> routes, double spacing)
    {
        var keys = new List<(bool Horizontal, double At)>();
        var groups = new Dictionary<(bool Horizontal, double At), List<Run>>();
        foreach (var (id, route) in routes)
        {
            var p = route.Points;
            for (var s = 1; s + 2 < p.Count; s++)
            {
                Point a = p[s], b = p[s + 1];
                var run = a.Y == b.Y
                    ? new Run(id, p, s, true, Math.Min(a.X, b.X), Math.Max(a.X, b.X))
                    : new Run(id, p, s, false, Math.Min(a.Y, b.Y), Math.Max(a.Y, b.Y));
                var key = (run.Horizontal, run.Horizontal ? a.Y : a.X);
                if (!groups.TryGetValue(key, out var list)) { groups[key] = list = []; keys.Add(key); }
                list.Add(run);
            }
        }
        foreach (var key in keys)
        {
            var group = groups[key];
            if (group.Count < 2) continue;
            var sorted = group.OrderBy(r => r.Lo).ThenBy(r => r.Hi).ThenBy(r => r.Id, StringComparer.Ordinal).ToList();
            // Clusters of runs that overlap each other (sharing only an end point does not count).
            var cluster = new List<Run>();
            var reach = double.NegativeInfinity;
            void Flush()
            {
                var order = cluster.Select(r => r.Id).Distinct().ToList();
                if (order.Count > 1)
                    foreach (var run in cluster)
                    {
                        var shift = (order.IndexOf(run.Id) - (order.Count - 1) / 2.0) * spacing;
                        var pts = run.Points;
                        if (run.Horizontal) { pts[run.Index] = pts[run.Index] with { Y = pts[run.Index].Y + shift }; pts[run.Index + 1] = pts[run.Index + 1] with { Y = pts[run.Index + 1].Y + shift }; }
                        else { pts[run.Index] = pts[run.Index] with { X = pts[run.Index].X + shift }; pts[run.Index + 1] = pts[run.Index + 1] with { X = pts[run.Index + 1].X + shift }; }
                    }
                cluster.Clear();
            }
            foreach (var run in sorted)
            {
                if (cluster.Count > 0 && run.Lo >= reach) Flush();
                cluster.Add(run);
                reach = Math.Max(reach, run.Hi);
            }
            Flush();
        }
    }

    private readonly record struct Run(string Id, List<Point> Points, int Index, bool Horizontal, double Lo, double Hi);

    /// <summary>The middle of the longest run that is not the first or last (those hug the shapes), else of the longest one.</summary>
    public static Point LabelPoint(IReadOnlyList<Point> points)
    {
        var best = -1.0;
        var at = points.Count > 0 ? points[0] : new Point(0, 0);
        var inner = points.Count > 3;
        for (var s = 0; s + 1 < points.Count; s++)
        {
            if (inner && (s == 0 || s == points.Count - 2)) continue;
            Point a = points[s], b = points[s + 1];
            var length = Math.Abs(a.X - b.X) + Math.Abs(a.Y - b.Y);
            if (length > best) { best = length; at = new((a.X + b.X) / 2, (a.Y + b.Y) / 2); }
        }
        return at;
    }

    /// <summary>An orthogonal polyline as SVG path data with rounded corners (the radius shrinks on short runs).</summary>
    public static string RoundedPath(IReadOnlyList<Point> points, double radius = 10, Func<double, string>? format = null)
    {
        if (points.Count == 0) return "";
        format ??= v => (v + 0.0).ToString(CultureInfo.InvariantCulture);
        var d = new StringBuilder($"M {format(points[0].X)} {format(points[0].Y)}");
        for (var i = 1; i < points.Count - 1; i++)
        {
            Point p = points[i - 1], c = points[i], n = points[i + 1];
            var r = Math.Min(radius, Math.Min(Distance(p, c) / 2, Distance(c, n) / 2));
            double inX = c.X - Math.Sign(c.X - p.X) * r, inY = c.Y - Math.Sign(c.Y - p.Y) * r;
            double outX = c.X + Math.Sign(n.X - c.X) * r, outY = c.Y + Math.Sign(n.Y - c.Y) * r;
            d.Append($" L {format(inX)} {format(inY)} Q {format(c.X)} {format(c.Y)} {format(outX)} {format(outY)}");
        }
        return d.Append($" L {format(points[^1].X)} {format(points[^1].Y)}").ToString();
    }

    private static double Distance(Point a, Point b) => Math.Sqrt((a.X - b.X) * (a.X - b.X) + (a.Y - b.Y) * (a.Y - b.Y));

    /// <summary>A small binary min-heap of (state, priority), the same as the app's so ties break the same way.</summary>
    private sealed class Heap
    {
        private readonly List<int> items = [];
        private readonly List<double> keys = [];
        public int Count => items.Count;

        public void Push(int item, double key)
        {
            items.Add(item); keys.Add(key);
            var i = items.Count - 1;
            while (i > 0)
            {
                var parent = (i - 1) >> 1;
                if (keys[parent] <= key) break;
                Swap(i, parent); i = parent;
            }
        }

        public (int Item, double Key) Pop()
        {
            var top = (items[0], keys[0]);
            int lastItem = items[^1]; double lastKey = keys[^1];
            items.RemoveAt(items.Count - 1); keys.RemoveAt(keys.Count - 1);
            if (items.Count > 0)
            {
                items[0] = lastItem; keys[0] = lastKey;
                var i = 0;
                while (true)
                {
                    int l = i * 2 + 1, r = l + 1, m = i;
                    if (l < items.Count && keys[l] < keys[m]) m = l;
                    if (r < items.Count && keys[r] < keys[m]) m = r;
                    if (m == i) break;
                    Swap(i, m); i = m;
                }
            }
            return top;
        }

        private void Swap(int a, int b)
        {
            (items[a], items[b]) = (items[b], items[a]);
            (keys[a], keys[b]) = (keys[b], keys[a]);
        }
    }
}
