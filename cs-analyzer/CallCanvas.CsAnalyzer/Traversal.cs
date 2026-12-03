namespace CallCanvas.CsAnalyzer;

/// <summary>
/// 起点から呼び出しを辿る。depth は呼び出しの段数（-1 = 制限なし。outgoing は呼び出し先が尽きるまで、incoming はルートまで）。
/// 宣言から実装（override）への接続は段数を使わない（interface 経由の呼び出しで実装まで一度に出す）。
/// </summary>
public static class Traversal
{
    public sealed record Result(List<Member> Windows, List<Edge> Connections);

    public static async Task<Result> OutgoingAsync(FactGraph graph, Member root, int depth)
    {
        var windows = new List<Member> { root };
        var depthOf = new Dictionary<Member, int> { [root] = 0 };
        var connections = new List<Edge>();
        var queue = new Queue<Member>();
        queue.Enqueue(root);

        while (queue.Count > 0)
        {
            var m = queue.Dequeue();
            var d = depthOf[m];
            var next = new List<(Edge edge, int depth)>();
            if (depth < 0 || d < depth)
            {
                next.AddRange((await graph.CallsFromAsync(m)).Select(e => (e, d + 1)));
            }
            next.AddRange((await graph.OverridesOfAsync(m)).Select(e => (e, d)));
            foreach (var (edge, nd) in next)
            {
                connections.Add(edge);
                if (depthOf.ContainsKey(edge.To)) continue;
                depthOf[edge.To] = nd;
                windows.Add(edge.To);
                queue.Enqueue(edge.To);
            }
        }
        return new Result(windows, connections);
    }

    public static async Task<Result> IncomingAsync(FactGraph graph, Member root, int depth)
    {
        var windows = new List<Member> { root };
        var depthOf = new Dictionary<Member, int> { [root] = 0 };
        var connections = new List<Edge>();
        var queue = new Queue<Member>();
        queue.Enqueue(root);

        while (queue.Count > 0)
        {
            var m = queue.Dequeue();
            var d = depthOf[m];
            var next = new List<(Edge edge, int depth)>();
            if (depth < 0 || d < depth)
            {
                next.AddRange((await graph.CallersOfAsync(m)).Select(e => (e, d + 1)));
            }
            next.AddRange((await graph.OverriddenByAsync(m)).Select(e => (e, d)));
            foreach (var (edge, nd) in next)
            {
                connections.Add(edge);
                if (depthOf.ContainsKey(edge.From)) continue;
                depthOf[edge.From] = nd;
                windows.Add(edge.From);
                queue.Enqueue(edge.From);
            }
        }
        return new Result(windows, connections);
    }
}
