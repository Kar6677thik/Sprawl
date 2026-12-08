using Sprawl.Contracts;
using Sprawl.Domain;
using static Sprawl.Domain.Tests.Sandbox;

namespace Sprawl.Domain.Tests;

/// <summary>Big canvases built one diagram at a time, as Claude builds them, must pack into a grid rather than a tower.</summary>
public sealed class BigCanvasTests
{
    private static string WideFlow(int n)
    {
        var lines = new List<string> { "flowchart LR" };
        for (var i = 0; i < 9; i++) lines.Add($"  n{n}_{i}[Step {i} of flow {n}] --> n{n}_{i + 1}[Step {i + 1} of flow {n}]");
        return string.Join("\n", lines);
    }

    [Fact]
    public void Wide_diagrams_added_one_call_at_a_time_pack_into_rows_without_overlapping()
    {
        var canvas = new Sandbox();
        for (var i = 0; i < 12; i++) canvas.Run(Mcp, new AddDiagramIntent($"Flow {i}", WideFlow(i), $"d{i}"));
        AssertPacked(canvas);
    }

    [Fact]
    public void Regions_made_first_and_filled_with_diagrams_later_still_pack_into_rows()
    {
        // The way a whole canvas is often seeded: every region up front (small and empty), then each diagram drawn into its region.
        var canvas = new Sandbox();
        canvas.Run(Mcp, [.. Enumerable.Range(0, 12).Select(i => (Intent)new AddRegionIntent($"Flow {i}"))]);
        for (var i = 0; i < 12; i++) canvas.Run(Mcp, new AddDiagramIntent($"Flow {i}", WideFlow(i), $"d{i}"));
        AssertPacked(canvas);
    }

    [Fact]
    public void Diagrams_nested_later_in_the_same_batch_keep_their_place_in_the_parent()
    {
        // Two diagrams made top-level, then nested into a diagram parent in the same batch: the end-of-batch re-placement is for
        // top-level diagrams only, so it must not stack both at the parent's first slot.
        var canvas = new Sandbox();
        canvas.Run(Mcp,
            new AddDiagramIntent("A", "flowchart TD\n  a1[One] --> a2[Two]", "a"),
            new AddDiagramIntent("B", "flowchart TD\n  b1[One] --> b2[Two]", "b"),
            new AddRegionIntent("Parent", "p", Layout: RegionLayouts.FlowDown),
            new NestRegionIntent("a", "p"),
            new NestRegionIntent("b", "p"));
        var (a, b) = (canvas.Region("A"), canvas.Region("B"));
        Assert.Equal(canvas.Region("Parent").Id, a.ParentId);
        Assert.False(a.X < b.X + b.W && b.X < a.X + a.W && a.Y < b.Y + b.H && b.Y < a.Y + a.H, $"A {a.X},{a.Y} overlaps B {b.X},{b.Y}");
    }

    private static void AssertPacked(Sandbox canvas)
    {
        var top = canvas.State.Regions.Values.Where(r => r.ParentId is null).ToList();
        Assert.Equal(12, top.Count);
        Assert.True(top.Min(r => r.W) > 2000, "the diagrams are wide");
        var (left, right) = (top.Min(r => r.X), top.Max(r => r.X + r.W));
        var (upper, lower) = (top.Min(r => r.Y), top.Max(r => r.Y + r.H));
        var (width, height) = (right - left, lower - upper);
        // A column of twelve would be about 12 regions tall and one wide; a packed canvas is wider than it is tall.
        Assert.True(top.Select(r => r.X).Distinct().Count() >= 3, $"regions sit in at least three columns, not one: {width}x{height}");
        Assert.True(height < width * 1.2, $"the canvas is not a tower: {width}x{height}");
        foreach (var a in top)
            foreach (var b in top.Where(b => string.CompareOrdinal(b.Id, a.Id) > 0))
                Assert.False(a.X < b.X + b.W && b.X < a.X + a.W && a.Y < b.Y + b.H && b.Y < a.Y + a.H, $"{a.Title} overlaps {b.Title}");
    }
}
