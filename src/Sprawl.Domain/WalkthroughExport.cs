using System.Globalization;
using System.Security;
using System.Text;
using System.Text.RegularExpressions;
using Sprawl.Contracts;

namespace Sprawl.Domain;

/// <summary>
/// A walkthrough taken out of Sprawl. As a self-playing SVG: the region drawn by <see cref="SvgRenderer"/>, a CSS timeline that
/// lights each step's items in turn and dims the rest, and the step's words in a band underneath. It needs no script, so it
/// plays where SVG is shown as an image (a README, a wiki, a slide); with reduced motion it holds still on the whole diagram.
/// As a Mermaid sequence diagram: each step's lit arrows as messages between participants, its words as a note.
/// </summary>
public static partial class WalkthroughExport
{
    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
    private const double FadeSeconds = 0.35;
    private const int CaptionBand = 96;
    private const int CaptionChars = 110;

    /// <summary>How long a step holds: enough to read its words (the player's autoplay uses the same rule).</summary>
    public static double DwellSeconds(string text)
    {
        var words = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Length;
        return Math.Clamp(2.2 + words * 0.26, 3, 9);
    }

    /// <summary>The ids a step lights: its highlights and marks, a region's contents, and the arrows between lit items.</summary>
    public static (HashSet<string> Nodes, HashSet<string> Edges) Lit(CanvasState state, WalkthroughStep step)
    {
        var nodes = new HashSet<string>(StringComparer.Ordinal);
        var edges = new HashSet<string>(StringComparer.Ordinal);
        foreach (var id in (step.Highlight ?? []).Concat(step.Marks?.Select(m => m.Target) ?? []))
        {
            if (state.Connections.ContainsKey(id)) { edges.Add(id); continue; }
            nodes.Add(id);
            if (!state.Regions.ContainsKey(id)) continue;
            var inside = new HashSet<string>(state.Regions.Values.Where(r => r.ParentId == id).Select(r => r.Id).Append(id), StringComparer.Ordinal);
            nodes.UnionWith(inside);
            nodes.UnionWith(state.Cards.Values.Where(c => c.RegionId is { } r && inside.Contains(r)).Select(c => c.Id));
        }
        foreach (var c in state.Connections.Values)
        {
            if (edges.Contains(c.Id)) { nodes.Add(c.SourceId); nodes.Add(c.TargetId); continue; }
            if (nodes.Contains(c.SourceId) && nodes.Contains(c.TargetId)) edges.Add(c.Id);
        }
        return (nodes, edges);
    }

    public static string AnimatedSvg(CanvasState state, Walkthrough walkthrough)
    {
        var region = state.Regions.GetValueOrDefault(walkthrough.RegionId) ?? throw SprawlException.NotFound("The walkthrough's region is gone.");
        var drawing = SvgRenderer.Render(state, region);
        var (w, h) = (region.W + 32, region.H + 32);
        var steps = walkthrough.Steps;
        var durations = steps.Select(s => DwellSeconds(s.Text)).ToList();
        var total = durations.Sum();
        var starts = new List<double>();
        var at = 0.0;
        foreach (var d in durations) { starts.Add(at); at += d; }
        var lit = steps.Select(s => Lit(state, s)).ToList();
        string P(double seconds) => (Math.Clamp(seconds / total, 0, 1) * 100).ToString("0.###", Inv) + "%";

        var css = new StringBuilder();
        css.Append($".wt [data-id]{{animation-duration:{N(total)}s;animation-iteration-count:infinite;animation-timing-function:ease-in-out}}");
        css.Append(".wt .caption{opacity:0;animation-duration:inherit}");
        // One keyframe track per item: full strength while a step lights it, dimmed otherwise. Items no step lights stay dimmed
        // throughout, and the empty steps (a note, a goto) show the whole drawing.
        var items = state.Cards.Keys.Concat(state.Connections.Keys).Concat(state.Regions.Keys).Where(id => drawing.Contains($"data-id=\"{id}\"", StringComparison.Ordinal)).ToList();
        var n = 0;
        foreach (var id in items)
        {
            var frames = new StringBuilder();
            for (var i = 0; i < steps.Count; i++)
            {
                var empty = lit[i].Nodes.Count == 0 && lit[i].Edges.Count == 0;
                var on = empty || lit[i].Nodes.Contains(id) || lit[i].Edges.Contains(id);
                var opacity = on ? "1" : "0.16";
                var stroke = on && !empty ? "var(--accent)" : "var(--stroke)";
                var from = Math.Min(starts[i] + FadeSeconds, starts[i] + durations[i] / 2);
                frames.Append($"{P(from)},{P(starts[i] + durations[i])}{{opacity:{opacity};--wt-stroke:{stroke}}}");
            }
            var name = $"k{n++}";
            css.Append($"@keyframes {name}{{0%{{opacity:1}}{frames}}}");
            css.Append($".wt [data-id=\"{id}\"]{{animation-name:{name}}}");
        }
        css.Append(".wt .node > :is(rect,path,ellipse,polygon,circle):first-child, .wt .edge > path{stroke:var(--wt-stroke,var(--stroke))}");
        // Captions: each shows only during its own step.
        for (var i = 0; i < steps.Count; i++)
        {
            var name = $"c{i}";
            var fadeIn = starts[i] + Math.Min(FadeSeconds, durations[i] / 4);
            var fadeOut = starts[i] + durations[i] - Math.Min(FadeSeconds, durations[i] / 4);
            css.Append($"@keyframes {name}{{0%,{P(starts[i])}{{opacity:0}}{P(fadeIn)},{P(fadeOut)}{{opacity:1}}{P(starts[i] + durations[i])},100%{{opacity:0}}}}");
            css.Append($".wt .caption-{i}{{animation:{name} {N(total)}s infinite}}");
        }
        css.Append("@media (prefers-reduced-motion: reduce){.wt [data-id],.wt .caption{animation:none!important}.wt .caption{opacity:0}.wt .caption-still{opacity:1}}");
        css.Append(".wt .caption-still{opacity:0}");
        css.Append(".wt .band{fill:var(--region)} .wt .caption text{fill:var(--text);font-size:15px} .wt .caption .count{fill:var(--muted);font-size:12px;font-weight:600}");

        var svg = new StringBuilder();
        svg.Append($"<svg xmlns=\"http://www.w3.org/2000/svg\" class=\"wt\" viewBox=\"0 0 {w} {h + CaptionBand}\" width=\"{w}\" height=\"{h + CaptionBand}\" font-family=\"Inter, system-ui, -apple-system, Segoe UI, sans-serif\" role=\"img\" aria-label=\"{Esc(walkthrough.Title)}\">");
        svg.Append($"<title>{Esc(walkthrough.Title)}</title>");
        svg.Append($"<desc>{Esc(string.Join(" ", steps.Select((s, i) => $"{i + 1}. {Plain(s.Text)}")))}</desc>");
        svg.Append($"<style>{css}</style>");
        svg.Append(drawing.Replace("<svg xmlns=\"http://www.w3.org/2000/svg\"", "<svg x=\"0\" y=\"0\"", StringComparison.Ordinal));
        svg.Append($"<rect class=\"band\" x=\"16\" y=\"{h - 8}\" width=\"{w - 32}\" height=\"{CaptionBand - 8}\" rx=\"12\"/>");
        for (var i = 0; i < steps.Count; i++)
            svg.Append(Caption($"caption caption-{i}", $"{i + 1} / {steps.Count}", Plain(steps[i].Text), h, w));
        svg.Append(Caption("caption caption-still", $"{steps.Count} steps", walkthrough.Summary ?? walkthrough.Title, h, w));
        svg.Append("</svg>");
        return svg.ToString();
    }

    private static string Caption(string cls, string count, string text, int top, int width)
    {
        var lines = Wrap(text, Math.Max(40, (width - 80) / 8), 2);
        var sb = new StringBuilder($"<g class=\"{cls}\"><text class=\"count\" x=\"36\" y=\"{top + 18}\">{Esc(count)}</text>");
        for (var l = 0; l < lines.Count; l++) sb.Append($"<text x=\"36\" y=\"{top + 42 + l * 21}\">{Esc(lines[l])}</text>");
        return sb.Append("</g>").ToString();
    }

    /// <summary>
    /// Mermaid <c>sequenceDiagram</c>: participants in order of first appearance, each step's lit arrows as messages (labelled
    /// with the connection's label), the step's words as a note. Parallel and alternate steps become <c>par</c> and <c>alt</c>.
    /// </summary>
    public static string Sequence(CanvasState state, Walkthrough walkthrough)
    {
        var names = new Dictionary<string, string>(StringComparer.Ordinal);
        var participants = new List<string>();
        string Alias(string id)
        {
            if (names.TryGetValue(id, out var alias)) return alias;
            alias = $"P{names.Count + 1}";
            names[id] = alias;
            var title = state.Cards.GetValueOrDefault(id)?.Title ?? state.Regions.GetValueOrDefault(id)?.Title ?? id;
            var actor = state.Cards.GetValueOrDefault(id)?.Shape == Shapes.Person ? "actor" : "participant";
            participants.Add($"    {actor} {alias} as {MermaidText(title)}");
            return alias;
        }
        var body = new StringBuilder();
        string? open = null;
        foreach (var step in walkthrough.Steps)
        {
            var (nodes, edges) = Lit(state, step);
            var messages = state.Connections.Values.Where(c => edges.Contains(c.Id)).OrderBy(c => c.CreatedAt).ThenBy(c => c.Id, StringComparer.Ordinal).ToList();
            var block = step.Kind is StepKinds.Parallel ? "par" : step.Kind is StepKinds.Alternate ? "alt" : null;
            if (block != open && open is not null) { body.Append("    end\n"); open = null; }
            if (block is not null && open is null)
            {
                body.Append($"    {block} {MermaidText(Plain(step.Text), 60)}\n");
                open = block;
            }
            else if (block is not null) body.Append($"    {(block == "alt" ? "else" : "and")} {MermaidText(Plain(step.Text), 60)}\n");
            // Participants line up in the order the story meets them.
            foreach (var c in messages) { Alias(c.SourceId); Alias(c.TargetId); }
            List<string> over = messages.Count > 0 ? [Alias(messages[0].SourceId), Alias(messages[^1].TargetId)]
                : nodes.Where(id => state.Cards.ContainsKey(id)).Take(2).Select(Alias).ToList();
            // A step that lights nothing (a note, a goto) still says its words, over the first participant.
            if (over.Count == 0 && names.Count > 0) over = [names.Values.First()];
            if (block is null && over.Count > 0)
                body.Append($"    Note over {string.Join(",", over.Distinct())}: {MermaidText(Plain(step.Text), 140)}\n");
            foreach (var c in messages)
            {
                var (from, to) = (Alias(c.SourceId), Alias(c.TargetId));
                var arrow = c.Line is LineStyles.Dashed or LineStyles.Dotted ? "-->>" : "->>";
                body.Append($"    {from}{arrow}{to}: {MermaidText(c.Label ?? "")}\n");
            }
        }
        if (open is not null) body.Append("    end\n");
        var sb = new StringBuilder("sequenceDiagram\n");
        sb.Append($"    title {MermaidText(walkthrough.Title)}\n");
        foreach (var p in participants) sb.Append(p).Append('\n');
        return sb.Append(body).ToString();
    }

    /// <summary>Step text without its Markdown emphasis, on one line.</summary>
    public static string Plain(string text) => Whitespace().Replace(Emphasis().Replace(text, "$2"), " ").Trim();

    /// <summary>Safe inside a Mermaid message or note: no line breaks, no characters Mermaid reads as syntax.</summary>
    private static string MermaidText(string text, int max = 80)
    {
        var clean = Whitespace().Replace(text.Replace(";", ",", StringComparison.Ordinal).Replace("#", "", StringComparison.Ordinal)
            .Replace(":", " -", StringComparison.Ordinal).Replace("%%", "%", StringComparison.Ordinal), " ").Trim();
        return clean.Length <= max ? clean : clean[..(max - 1)].TrimEnd() + "…";
    }

    private static List<string> Wrap(string text, int chars, int maxLines)
    {
        var lines = new List<string>();
        var line = new StringBuilder();
        foreach (var word in text.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            if (line.Length > 0 && line.Length + 1 + word.Length > chars)
            {
                lines.Add(line.ToString());
                line.Clear();
                if (lines.Count == maxLines) break;
            }
            if (line.Length > 0) line.Append(' ');
            line.Append(word);
        }
        if (lines.Count < maxLines && line.Length > 0) lines.Add(line.ToString());
        else if (lines.Count == maxLines && text.Length > string.Join(" ", lines).Length) lines[^1] = lines[^1].TrimEnd('.', ',') + "…";
        return lines;
    }

    private static string Esc(string text) => SecurityElement.Escape(text) ?? "";
    private static string N(double value) => Math.Round(value, 2).ToString(Inv);

    [GeneratedRegex(@"(\*\*|__|\*|_|`)(.+?)\1")]
    private static partial Regex Emphasis();
    [GeneratedRegex(@"\s+")]
    private static partial Regex Whitespace();
}
