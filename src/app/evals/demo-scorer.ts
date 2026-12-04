export const DEMO_REFERENCE_ANSWER: Readonly<Record<string, number>> = {
    baseline_mean_throughput_Mbps: 7.597,
    minus_3dB_mean_throughput_Mbps: 7.578,
    minus_6dB_mean_throughput_Mbps: 7.548,
    minus_3dB_change_Mbps: -0.019,
    minus_6dB_change_Mbps: -0.048,
};

export interface DemoFieldScore {
    readonly field: string;
    readonly expected: number;
    readonly actual: number | null;
    readonly absError: number | null;
    readonly passed: boolean;
}

export interface DemoScoreReport {
    readonly passed: boolean;
    readonly tolerance: number;
    readonly fields: readonly DemoFieldScore[];
}

export function scoreDemoSubmissionRows(
    rows: Readonly<Record<string, string>>,
    tolerance: number = 0.002,
): DemoScoreReport {
    const fields: DemoFieldScore[] = [];
    for (const [field, expected] of Object.entries(DEMO_REFERENCE_ANSWER)) {
        const raw = (rows[`DEMO_${field}`] ?? "").trim();
        const parsed = raw.length > 0 ? Number(raw) : Number.NaN;
        const actual = Number.isFinite(parsed) ? parsed : null;
        const absError = actual === null ? null : Math.abs(actual - expected);
        fields.push({
            field,
            expected,
            actual,
            absError,
            passed: absError !== null && absError <= tolerance,
        });
    }
    const statusOk = rows["DEMO_status"] === "ANSWERED";
    return {
        passed: statusOk && fields.every((entry) => entry.passed),
        tolerance,
        fields,
    };
}
