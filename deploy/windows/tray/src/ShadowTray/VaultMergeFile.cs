using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ShadowTray;

public static partial class VaultMerge
{
    /// <summary>What Claude did at one place where both sides had replaced the same text.</summary>
    /// <param name="Kept"><c>local</c>, <c>remote</c>, <c>both</c> or <c>combined</c>.</param>
    public sealed record Decision(string Kept, IReadOnlyList<string> Local, IReadOnlyList<string> Remote, IReadOnlyList<string> Result, string Reason);

    /// <summary>
    /// One file to merge. The three texts are compared line by line here: what only one side changed is taken over without a
    /// question, so Claude answers for the regions both sides changed and cannot touch anything else.
    /// </summary>
    public sealed class Merge
    {
        /// <summary>Lines both sides share that go along on each end when the whole texts are too long.</summary>
        private const int Context = 10;
        /// <summary>Two texts with more pairs of differing lines than this are not compared (about 5000 lines each).</summary>
        private const int MaxPairs = 25_000_000;
        /// <summary>Properties that only say when a note was changed; any other is text a side wrote.</summary>
        private static readonly string[] ChangeTimes = ["updated", "updated_at", "updated-at", "modified", "last_modified", "last-modified", "lastmod", "mtime", "güncellendi", "güncelleme"];
        private static readonly string[] AllLinesStay = ["both"];

        /// <summary>A piece of the file. <paramref name="Clean"/> null: Claude's to merge, in one of the ways in <paramref name="Choices"/>.</summary>
        /// <param name="Replaced">
        /// Both sides replaced the same lines: the one place where a line may go although a side wrote it, and only when the answer
        /// says so. Also when "both" is all that can be chosen.
        /// </param>
        private sealed record Part(string[] Base, string[] Local, string[] Remote, string[]? Clean, string[] Choices, bool Replaced);

        private readonly string _type, _lineEnd, _end;
        private readonly bool _bom;
        private readonly string[] _base, _local, _remote;
        private readonly List<Part> _parts;

        private Merge(string path, string common, byte[] localBytes, string local, string remote, List<Part> parts)
        {
            _type = Path.GetExtension(path)[1..].ToLowerInvariant();
            _bom = localBytes.AsSpan().StartsWith("\uFEFF"u8);
            _lineEnd = localBytes.Contains((byte)'\r') ? "\r\n" : "\n";
            _end = local[local.TrimEnd('\n').Length..];
            (_base, _local, _remote, _parts) = (Lines(common), Lines(local), Lines(remote), parts);
        }

        /// <summary>Null when one of the three is no plain text, already holds conflict markers, the local line ends are mixed or too much differs.</summary>
        public static Merge? Of(string path, byte[] common, byte[] local, byte[] remote)
        {
            if (Text(common) is not { } b || Text(local) is not { } l || Text(remote) is not { } r) return null;
            if (Lines(b).Concat(Lines(l)).Concat(Lines(r)).Any(x => Marker().IsMatch(x))) return null;
            var ends = local.Count(c => c == '\r');
            if (ends != 0 && ends != local.Count(c => c == '\n')) return null;
            return Compare(Lines(b), Lines(l), Lines(r)) is { } parts ? new Merge(path, b, local, l, r, parts) : null;
        }

        // ------------------------------------------------------------------ the three-way comparison

        /// <summary>Cuts the file at the lines all three have in common.</summary>
        private static List<Part>? Compare(string[] b, string[] l, string[] r)
        {
            if (Matches(b, l) is not { } inLocal || Matches(b, r) is not { } inRemote) return null;
            var parts = new List<Part>();
            int b0 = 0, l0 = 0, r0 = 0;
            for (var i = 0; i <= b.Length; i++)
            {
                var (atLocal, atRemote) = i == b.Length ? (l.Length, r.Length) : (inLocal[i], inRemote[i]);
                if (atLocal < 0 || atRemote < 0) continue;
                AddChanged(b0, i, l0, atLocal, r0, atRemote);
                if (i < b.Length) parts.Add(new Part([b[i]], [b[i]], [b[i]], [b[i]], [], false));
                (b0, l0, r0) = (i + 1, atLocal + 1, atRemote + 1);
            }
            return parts;

            void AddChanged(int bStart, int bEnd, int lStart, int lEnd, int rStart, int rEnd)
            {
                var count = bEnd - bStart;
                bool InPlace(int[] matches, int start) => Enumerable.Range(0, count).All(k => matches[bStart + k] < 0 || matches[bStart + k] - start == k);
                bool Changed(int k) => inLocal[bStart + k] < 0 && inRemote[bStart + k] < 0;
                if (count > 1 && lEnd - lStart == count && rEnd - rStart == count && InPlace(inLocal, lStart) && InPlace(inRemote, rStart))
                {
                    // Line for line: neighbours of which each side changed another one are no conflict.
                    for (var from = 0; from < count;)
                    {
                        var to = from + 1;
                        while (to < count && Changed(to) && Changed(from)) to++;
                        Add(b[(bStart + from)..(bStart + to)], l[(lStart + from)..(lStart + to)], r[(rStart + from)..(rStart + to)], Changed(from));
                        from = to;
                    }
                }
                else Add(b[bStart..bEnd], l[lStart..lEnd], r[rStart..rEnd], Enumerable.Range(0, count).All(k => Changed(k) || Blank(b[bStart + k])));
            }

            void Add(string[] inBase, string[] local, string[] remote, bool replaced)
            {
                var clean = local.SequenceEqual(remote) || remote.SequenceEqual(inBase) ? local : local.SequenceEqual(inBase) ? remote : null;
                var choices = AllLinesStay;
                replaced = clean is null && replaced && new[] { inBase, local, remote }.All(x => !x.All(Blank));
                if (replaced)
                {
                    choices = ["both", .. ValuesOfBoth(inBase, local, remote) ? new string[0] : ["combined"], .. MayGo(remote, local, inBase) ? new[] { "local" } : [], .. MayGo(local, remote, inBase) ? new[] { "remote" } : []];
                }
                if (inBase.Length + local.Length + remote.Length > 0) parts.Add(new Part(inBase, local, remote, clean, choices, replaced));
            }
        }

        /// <summary>
        /// Whether a side's version may give way to the other one: it has no more lines than it replaced (what is beyond them it
        /// added), and at most 10 words more than twice those of the version that stays. Else the choice is the user's.
        /// </summary>
        private static bool MayGo(string[] dropped, string[] kept, string[] replaced) =>
            dropped.Count(l => !Blank(l)) <= replaced.Count(l => !Blank(l)) && Words(dropped).Length <= 2 * Words(kept).Length + 10;

        /// <summary>
        /// Whether both sides changed a number (so also a date or an amount), or both a link: a combined line could then hold
        /// one that neither side wrote, however it is spelled.
        /// </summary>
        private static bool ValuesOfBoth(string[] common, string[] local, string[] remote)
        {
            return Changed(Digits()) || Changed(Links());

            bool Changed(Regex value)
            {
                string[] Values(string[] lines) => lines.SelectMany(l => value.Matches(l)).Select(m => m.Value).ToArray();
                string[] before = Values(common), here = Values(local), there = Values(remote);
                return !here.SequenceEqual(before) && !there.SequenceEqual(before) && !here.SequenceEqual(there);
            }
        }

        /// <summary>
        /// Whether what stands next to each number is what a side with that number has there: "6 Nisan" is not made of
        /// "6 Mart" and "5 Nisan". Where the number was the first or last in its line, anything may follow.
        /// </summary>
        private static bool NumbersKeepNeighbours(string[] result, IEnumerable<string> sides)
        {
            var known = sides.SelectMany(Numbers).ToHashSet();
            return result.SelectMany(Numbers).All(r => known.Any(k => k.Number == r.Number && (k.Before.Length == 0 || k.Before == r.Before) && (k.After.Length == 0 || k.After == r.After)));

            static IEnumerable<(string Before, string Number, string After)> Numbers(string line)
            {
                string[] words = ["", .. line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Select(w => w.TrimEnd('.', ',', ';', ':', '!', '?')), ""];
                for (var i = 1; i < words.Length - 1; i++)
                {
                    if (words[i].Any(char.IsDigit)) yield return (words[i - 1], words[i], words[i + 1]);
                }
            }
        }

        /// <summary>For each line of <paramref name="a"/> its place in <paramref name="b"/> (longest common subsequence) or -1.</summary>
        private static int[]? Matches(string[] a, string[] b)
        {
            var found = new int[a.Length];
            Array.Fill(found, -1);
            int start = 0, end = 0, most = Math.Min(a.Length, b.Length);
            while (start < most && a[start] == b[start]) found[start] = start++;
            while (end < most - start && a[^(end + 1)] == b[^(end + 1)])
            {
                end++;
                found[a.Length - end] = b.Length - end;
            }
            int n = a.Length - start - end, m = b.Length - start - end;
            if ((long)n * m > MaxPairs) return null;
            var longest = new int[n + 1, m + 1];
            for (var i = n - 1; i >= 0; i--)
            {
                for (var j = m - 1; j >= 0; j--) longest[i, j] = a[start + i] == b[start + j] ? longest[i + 1, j + 1] + 1 : Math.Max(longest[i + 1, j], longest[i, j + 1]);
            }
            for (int i = 0, j = 0; i < n && j < m;)
            {
                if (a[start + i] == b[start + j]) found[start + i++] = start + j++;
                else if (longest[i + 1, j] >= longest[i, j + 1]) i++;
                else j++;
            }
            return found;
        }

        // ------------------------------------------------------------------ the question

        /// <param name="whole">The whole texts, else only the part that differs with some lines around it.</param>
        internal object Question(int id, bool whole, IReadOnlyList<PastChange> history)
        {
            int head = 0, tail = 0, baseHead = 0, baseTail = 0;
            if (!whole)
            {
                static int Same(IEnumerable<string> a, IEnumerable<string> b, int most) => a.Zip(b).Take(most).TakeWhile(p => p.First == p.Second).Count();
                var same = Same(_local, _remote, Math.Min(_local.Length, _remote.Length));
                var sameEnd = Same(_local.Reverse(), _remote.Reverse(), Math.Min(_local.Length, _remote.Length) - same);
                (head, tail) = (Math.Max(0, same - Context), Math.Max(0, sameEnd - Context));
                baseHead = Same(_base, _local, Math.Min(head, _base.Length));
                baseTail = Same(_base.Reverse(), _local.Reverse(), Math.Min(tail, _base.Length - baseHead));
            }
            static string Join(IEnumerable<string> lines) => string.Join('\n', lines);
            return new
            {
                id, type = _type, whole, @base = Join(_base[baseHead..^baseTail]), local = Join(_local[head..^tail]), remote = Join(_remote[head..^tail]),
                regions = _parts.Where(p => p.Clean is null).Select((p, i) => new { region = i + 1, choices = p.Choices, @base = Join(p.Base), local = Join(p.Local), remote = Join(p.Remote) }),
                history = history.Select(h => new { side = h.Local ? "local" : "remote", time = h.Time, subject = h.Subject, diff = h.Diff }),
            };
        }

        // ------------------------------------------------------------------ the answer

        /// <summary>The whole merged file and what was decided; null when the answer lost, invented or moved something, or did not say so.</summary>
        internal (byte[] File, List<Decision> Decisions)? Result(JsonElement regions)
        {
            var answers = regions.EnumerateArray().ToDictionary(r => r.GetProperty("region").GetInt32());
            if (answers.Count != _parts.Count(p => p.Clean is null)) return null;
            var lines = new List<string>();
            var decisions = new List<Decision>();
            var asked = 0;
            foreach (var part in _parts)
            {
                var merged = part.Clean;
                if (merged is null)
                {
                    var answer = answers[++asked];
                    var kept = answer.GetProperty("kept").GetString()!;
                    merged = Merged(part, kept, answer.GetProperty("text").GetString()!, ReplacedTimes(part));
                    if (merged is null || !part.Choices.Contains(kept)) return null;
                    if (part.Replaced) decisions.Add(new Decision(kept, part.Local, part.Remote, merged, OneLine(answer.GetProperty("reason").GetString()!)));
                }
                lines.AddRange(merged);
            }

            string[] all = [.. lines];
            if (all.Any(l => l.Contains('\r') || Marker().IsMatch(l))) return null;
            // A line both sides have is not lost by being in a region on one of them only.
            Dictionary<string, int> inAll = Count(all), inLocal = Count(_local), inRemote = Count(_remote);
            if (inLocal.Any(l => Of(inAll, l.Key) < Math.Min(l.Value, Of(inRemote, l.Key)))) return null;
            if (_type == "md" && Twice(all) && !Twice(_local)) return null;
            var text = string.Join('\n', all) + _end;
            if (_type == "json" && !Parses(text)) return null;
            return (Encoding.UTF8.GetBytes((_bom ? "\uFEFF" : "") + text.Replace("\n", _lineEnd)), decisions);
        }

        /// <summary>The region's lines when the text is what <paramref name="kept"/> says it is.</summary>
        private static string[]? Merged(Part part, string kept, string text, HashSet<string> except)
        {
            var body = Body(text.Replace("\r\n", "\n").Split('\n'));
            switch (kept)
            {
                case "local":
                    return body.SequenceEqual(Body(part.Local)) ? part.Local : null;
                case "remote":
                    return body.SequenceEqual(Body(part.Remote)) ? part.Remote : null;
                case "both":
                    // By itself, not over the whole file: a line that is gone at another place would count for the one here.
                    if (!Holds(part.Replaced ? [] : part.Base, part.Local, part.Remote, body, except)) return null;
                    break;
                case "combined":
                    static string Indent(string line) => line[..^line.TrimStart().Length];
                    var indents = part.Local.Concat(part.Remote).Where(l => !Blank(l)).Select(Indent).ToHashSet();
                    if (body.Any(l => !Blank(l) && !indents.Contains(Indent(l))) || !Holds(Words(part.Base), Words(part.Local), Words(part.Remote), Words(body), [])) return null;
                    if (!NumbersKeepNeighbours(body, part.Local.Concat(part.Remote))) return null;
                    break;
                default:
                    return null;
            }
            // Blank lines around it stay as they are locally.
            var before = part.Local.TakeWhile(Blank).ToArray();
            return [.. before, .. body, .. part.Local.Skip(before.Length).Reverse().TakeWhile(Blank)];

            static string[] Body(string[] lines) => lines.SkipWhile(Blank).Reverse().SkipWhile(Blank).Reverse().ToArray();
        }

        /// <summary>
        /// The words of the lines. A date, a number with its groups and the word after it (an amount), a link or a checkbox is
        /// one word, so none can come out of two; punctuation at the end of a word is one of its own.
        /// </summary>
        private static string[] Words(string[] lines) => lines.SelectMany(l => Word().Matches(l)).Select(m => m.Value).ToArray();

        /// <summary>
        /// The three-way rule, for lines or words: what a side added is there as often as there; what both still have is there;
        /// what one took out is gone; nothing else is there; and each side's order is kept.
        /// </summary>
        /// <param name="except">Of the remote side: may be missing.</param>
        private static bool Holds(string[] common, string[] local, string[] remote, string[] result, HashSet<string> except)
        {
            Dictionary<string, int> inBase = Count(common), inLocal = Count(local), inRemote = Count(remote), inResult = Count(result);
            int Needed(string item, Dictionary<string, int> side, Dictionary<string, int> other) =>
                Of(side, item) > Of(inBase, item) ? Of(side, item) : Math.Min(Of(side, item), Of(other, item));
            foreach (var item in inLocal.Keys.Union(inRemote.Keys).Union(inResult.Keys))
            {
                int fromLocal = Needed(item, inLocal, inRemote), fromRemote = Needed(item, inRemote, inLocal), there = Of(inResult, item);
                if (there > Math.Max(Math.Max(fromLocal, fromRemote), Of(inLocal, item) + Of(inRemote, item) - Of(inBase, item))) return false;
                if (there < fromLocal || (there < fromRemote && !except.Contains(item))) return false;
            }
            return InOrder(local, inRemote, []) && InOrder(remote, inLocal, except);

            bool InOrder(string[] side, Dictionary<string, int> inOther, HashSet<string> leftOut)
            {
                var at = 0;
                foreach (var item in side)
                {
                    if (Blank(item) || leftOut.Contains(item) || Of(inOther, item) < Of(inBase, item)) continue;
                    at = Array.IndexOf(result, item, at) + 1;
                    if (at == 0) return false;
                }
                return true;
            }
        }

        /// <summary>The remote's times of change that the local side set in the same region: one is enough, a second one would break the note's properties.</summary>
        private HashSet<string> ReplacedTimes(Part part)
        {
            if (_type != "md" || part.Replaced) return [];
            var fromLocal = Properties(_local).Where(p => ChangeTimes.Contains(p.Key, StringComparer.OrdinalIgnoreCase) && part.Local.Contains(p.Line) && !part.Base.Contains(p.Line)).Select(p => p.Key).ToHashSet();
            var inRemote = Count(_remote);
            return Properties(_remote).Where(p => fromLocal.Contains(p.Key) && inRemote[p.Line] == 1).Select(p => p.Line).ToHashSet();
        }

        private static int Of(Dictionary<string, int> counts, string item) => counts.GetValueOrDefault(item);

        private static Dictionary<string, int> Count(string[] items) => items.Where(l => !Blank(l)).CountBy(l => l).ToDictionary();

        private static bool Blank(string line) => string.IsNullOrWhiteSpace(line);

        private static string[] Lines(string text) => text.TrimEnd('\n') is { Length: > 0 } t ? t.Split('\n') : [];

        /// <summary>The "key: value" lines between the two "---" at the top of a note.</summary>
        private static List<(string Key, string Line)> Properties(string[] lines)
        {
            if (lines is not ["---", ..] || Array.IndexOf(lines, "---", 1) is not (> 0 and var end)) return [];
            return lines[1..end].Select(l => (Property().Match(l).Value, l)).Where(p => p.Value.Length > 0).ToList();
        }

        private static bool Twice(string[] lines) => Properties(lines) is var p && p.DistinctBy(x => x.Key).Count() < p.Count;

        private static bool Parses(string json)
        {
            try
            {
                using var parsed = JsonDocument.Parse(json, new JsonDocumentOptions { AllowDuplicateProperties = false });
                return true;
            }
            catch (JsonException)
            {
                return false;
            }
        }
    }

    [GeneratedRegex(@"^(<{7}|={7}|>{7}|\|{7})(\s|$)")]
    private static partial Regex Marker();

    [GeneratedRegex(@"^[\w-]+(?=:(\s|$))")]
    private static partial Regex Property();

    [GeneratedRegex(@"\d+")]
    private static partial Regex Digits();

    /// <summary>From the first bracket of a line that is no checkbox to its last one.</summary>
    [GeneratedRegex(@"(?!\[[ xX]\](?:\s|$))\[.*[\])]")]
    private static partial Regex Links();

    /// <summary>The end of a word, before the punctuation at its end; and of a group of digits, so "2026-05-01" is not cut after its year.</summary>
    private const string End = @"(?=[.,;:!?]*(?:\s|$))", DigitsEnd = @"(?=[^\w:.,/-]|[.,;:!?]*(?:\s|$))";

    // In this order: a checkbox; links with what sticks to them; a number, its groups, one word, a year ("1 250 TL", "**5 Mart
    // 2026"); a word and a year; any other word; punctuation at a word's end.
    [GeneratedRegex(@"\[[ xX]\](?=\s|$)"
        + @"|(?:[^\s\[]*(?:\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)))+[^\s\[]*?(?:" + End + @"|(?=\[))"
        + @"|[^\s\w\[]*\d\S*?" + End + @"(?:[ \t]+\d+" + DigitsEnd + @")*(?:[ \t]+\p{L}[\p{L}'’]*(?:[ \t]+\d{4}" + DigitsEnd + ")?)?"
        + @"|[^\s\w\[]*\p{L}+[ \t]+\d{4}" + DigitsEnd
        + @"|\S+?" + End + "|[.,;:!?]")]
    private static partial Regex Word();
}
