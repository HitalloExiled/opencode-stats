// Locale-aware formatting (Psychoscript port of src/format.ts + the cost
// formatters in src/cost.ts).
//
// The Psychoscript VM has no `Intl`, so the locale-dependent pieces are
// hand-rolled: PT-BR groups with `.` and decimals with `,` and abbreviates
// compact tokens as mil/mi/bi; EN-US groups with `,`, decimals with `.` and
// uses k/m/b. Durations stay unit-suffixed in both languages (parity with the
// legacy, which never localized them). The clock is 24-hour HH:MM in both
// locales — the legacy's en-US `hour: "2-digit"` defaults to 12-hour with
// AM/PM, which read wrong next to the 24h axis labels; deterministic 24h is
// the agreed behavior.

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    const { cost } = require("./pure") as PureExports;

    /**
     * Build the formatters bound to the app's I18n service.
     * @param I18n the I18n service (`ctx.GetService("I18n")`)
     */
    function createFormat(I18n: I18nService): Formatter {
        /** True when the interface language is Portuguese (pt-BR). */
        function isPt(): boolean {
            const locale = I18n.Locale();
            const id = typeof locale.id === "string" ? locale.id : "";
            const tag = typeof locale.tag === "string" ? locale.tag : "";
            return id === "br" || id.startsWith("pt") || tag.startsWith("pt");
        }

        /** Group the integer part of `intStr` (pt `1.234`, en `1,234`). */
        function group(intStr: string, pt: boolean): string {
            const sep = pt ? "." : ",";
            let out = "";
            let count = 0;
            for (let i = intStr.length - 1; i >= 0; i--) {
                out = (intStr[i] ?? "") + out;
                count++;
                if (count % 3 === 0 && i > 0) out = sep + out;
            }
            return out;
        }

        /** Fixed-decimal formatting with the locale's separators. */
        function fixed(value: number, digits: number, pt: boolean): string {
            const neg = value < 0;
            const rounded = Math.abs(value).toFixed(digits);
            const dot = rounded.indexOf(".");
            const int = dot === -1 ? rounded : rounded.slice(0, dot);
            const frac = dot === -1 ? "" : rounded.slice(dot + 1);
            const dec = frac.length > 0 ? (pt ? "," : ".") + frac : "";
            return (neg ? "-" : "") + group(int, pt) + dec;
        }

        /** Plain integer with locale grouping. */
        function formatNumber(value: number): string {
            return fixed(value, 0, isPt());
        }

        /** Fixed-decimal rate, em dash when absent. */
        function formatRate(value: number | undefined, digits = 1): string {
            if (value === undefined || !Number.isFinite(value)) return "—";
            return fixed(value, digits, isPt());
        }

        /** Compact tokens: <1000 plain, else mil/mi/bi (pt) or k/m/b (en). */
        function formatTokens(value: number): string {
            if (!Number.isFinite(value)) return "0";
            if (value < 1000) return fixed(value, 0, isPt());
            const digits = value >= 100_000 ? 0 : 1;
            const units: [string, number][] = isPt()
                ? [["bi", 1_000_000_000], ["mi", 1_000_000], ["mil", 1000]]
                : [["b", 1_000_000_000], ["m", 1_000_000], ["k", 1000]];
            for (const unit of units) {
                if (value >= unit[1]) return fixed(value / unit[1], digits, isPt()) + unit[0];
            }
            return fixed(value, 0, isPt());
        }

        /** Byte sizes, matching the legacy exactly (B/KB/MB, one decimal). */
        function formatBytes(value: number): string {
            if (!Number.isFinite(value) || value <= 0) return "0 B";
            if (value < 1024) return `${formatNumber(value)} B`;
            if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
            return `${(value / (1024 * 1024)).toFixed(1)} MB`;
        }

        /** Percent with the given precision, em dash when absent. */
        function formatPercent(value: number | undefined, digits = 0): string {
            if (value === undefined || !Number.isFinite(value)) return "—";
            return `${fixed(value, digits, isPt())}%`;
        }

        /** Short duration, locale-free (parity with the legacy). */
        function formatDuration(ms: number | undefined): string {
            if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
            if (ms < 1000) return `${Math.round(ms)}ms`;
            if (ms < 60_000) {
                const seconds = ms / 1000;
                return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
            }
            const totalSeconds = Math.round(ms / 1000);
            const minutes = Math.floor(totalSeconds / 60);
            const seconds = totalSeconds % 60;
            if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
            const hours = Math.floor(minutes / 60);
            const rest = minutes % 60;
            return `${hours}h ${String(rest).padStart(2, "0")}m`;
        }

        /** Local 24-hour clock HH:MM. */
        function formatClock(epoch: number): string {
            if (!Number.isFinite(epoch)) return "—";
            const date = new Date(epoch);
            const hour = String(date.getHours()).padStart(2, "0");
            const minute = String(date.getMinutes()).padStart(2, "0");
            return `${hour}:${minute}`;
        }

        /** USD amount: `$1.23` (en) or `US$ 1,23` (pt), em dash when absent. */
        function formatCost(value: number | undefined, digits = 2): string {
            if (value === undefined || !Number.isFinite(value)) return "—";
            const body = fixed(value, digits, isPt());
            return isPt() ? `US$ ${body}` : `$${body}`;
        }

        /** Cost axis label with the precision the scale needs. */
        function formatCostAxis(value: number, scale: number): string {
            return formatCost(value, cost.costAxisDigits(scale));
        }

        /** Short local date for the crossing label; year when it matters. */
        function formatCostDate(t: number, withYear = false): string {
            if (!Number.isFinite(t)) return "—";
            return I18n.Date(t, withYear ? "monthDayYear" : "monthDay");
        }

        return {
            isPt,
            formatNumber,
            formatRate,
            formatTokens,
            formatBytes,
            formatPercent,
            formatDuration,
            formatClock,
            formatCost,
            formatCostAxis,
            formatCostDate,
        };
    }

    module.exports = { createFormat };
})();