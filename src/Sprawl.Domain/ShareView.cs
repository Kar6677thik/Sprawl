using Sprawl.Contracts;

namespace Sprawl.Domain;

/// <summary>
/// What a read-only share link shows: the whole canvas, or one region with its groups, and nothing outside it. Connections and
/// walkthroughs come along only when everything they touch or name is inside; a card's detail link to a region outside is dropped. Tags
/// and the collection (how the owner files the canvas) are left out.
/// </summary>
public static class ShareView
{
    public static CanvasState Filter(CanvasState state, string? regionId)
    {
        var meta = state.Meta! with { Tags = [], Collection = null, Pinned = false, Archived = false };
        var regions = regionId is null
            ? state.Regions.Values.ToList()
            : state.Regions.Values.Where(r => r.Id == regionId || r.ParentId == regionId).ToList();
        var keep = regions.Select(r => r.Id).ToHashSet(StringComparer.Ordinal);
        var cards = state.Cards.Values.Where(c => regionId is null || (c.RegionId is not null && keep.Contains(c.RegionId))).ToList();
        var ids = keep.Concat(cards.Select(c => c.Id)).ToHashSet(StringComparer.Ordinal);
        var view = new CanvasState { Meta = meta };
        foreach (var region in regions)
            view.Regions[region.Id] = region.Id == regionId ? region with { ParentId = null, X = 0, Y = 0 } : region;
        foreach (var card in cards)
            view.Cards[card.Id] = card.Detail is { } detail && !keep.Contains(detail) ? card with { Detail = null } : card;
        foreach (var connection in state.Connections.Values.Where(c => ids.Contains(c.SourceId) && ids.Contains(c.TargetId)))
            view.Connections[connection.Id] = connection;
        foreach (var sketch in state.Sketches.Values.Where(s => regionId is null || (s.RegionId is not null && keep.Contains(s.RegionId))))
            view.Sketches[sketch.Id] = sketch;
        // A walkthrough comes along only when every item it lights or marks is shared too: a step may name a card in a region
        // outside the share by id, and its id and mark note must not reach an anonymous reader.
        var visible = ids.Concat(view.Connections.Keys).ToHashSet(StringComparer.Ordinal);
        var shared = state.Walkthroughs.Values.Where(w => keep.Contains(w.RegionId)
            && w.Steps.All(step => (step.Highlight ?? []).All(visible.Contains) && (step.Marks ?? []).All(m => visible.Contains(m.Target))
                && (step.Reveal ?? []).All(visible.Contains))).ToList();
        var sharedIds = shared.Select(w => w.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var walkthrough in shared)
            // Presenter notes are the owner's: an audience never sees them. A goto to a walkthrough outside the share keeps its words
            // but loses its target, whose id must not leave either; the viewer simply has nowhere to jump.
            view.Walkthroughs[walkthrough.Id] = walkthrough with
            {
                Steps = [.. walkthrough.Steps.Select(step => step with { Notes = null, Goto = step.Goto is { } to && sharedIds.Contains(to) ? to : null })],
            };
        return view;
    }
}
