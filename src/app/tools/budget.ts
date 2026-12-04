export type BudgetAvailability =
    | { readonly kind: "available"; readonly remaining: number }
    | { readonly kind: "exhausted" };

export interface RunMetrics {
    readonly simulationsUsed: number;
    readonly simulationLimit: number;
    readonly toolCalls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
}

export interface BudgetState {
    readonly simulationLimit: number;
    readonly simulationsUsed: number;
    readonly toolCalls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
}

export type SimulationReservation =
    | { readonly ok: true; readonly state: BudgetState; readonly remaining: number }
    | { readonly ok: false; readonly state: BudgetState; readonly reason: string };

export function createBudgetState(simulationLimit: number): BudgetState {
    if (!Number.isInteger(simulationLimit) || simulationLimit < 0) {
        throw new RangeError(
            `simulationLimit must be a non-negative integer, received ${simulationLimit}`,
        );
    }
    return {
        simulationLimit,
        simulationsUsed: 0,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
    };
}

export function getBudgetAvailability(state: BudgetState): BudgetAvailability {
    const remaining = state.simulationLimit - state.simulationsUsed;
    if (remaining <= 0) {
        return { kind: "exhausted" };
    }
    return { kind: "available", remaining };
}

export function reserveSimulation(state: BudgetState): SimulationReservation {
    const availability = getBudgetAvailability(state);
    if (availability.kind === "exhausted") {
        return {
            ok: false,
            state,
            reason: `Simulation budget exhausted (${state.simulationsUsed}/${state.simulationLimit}). Do not call run_simulation again; compute your final JSON answer from existing results.`,
        };
    }
    const nextState: BudgetState = {
        ...state,
        simulationsUsed: state.simulationsUsed + 1,
    };
    return {
        ok: true,
        state: nextState,
        remaining: nextState.simulationLimit - nextState.simulationsUsed,
    };
}

export function recordToolCall(state: BudgetState): BudgetState {
    return {
        ...state,
        toolCalls: state.toolCalls + 1,
    };
}

export function recordTokenUsage(
    state: BudgetState,
    usage: { readonly inputTokens: number; readonly outputTokens: number },
): BudgetState {
    return {
        ...state,
        inputTokens: state.inputTokens + Math.max(0, usage.inputTokens),
        outputTokens: state.outputTokens + Math.max(0, usage.outputTokens),
    };
}

export function toRunMetrics(state: BudgetState): RunMetrics {
    return {
        simulationsUsed: state.simulationsUsed,
        simulationLimit: state.simulationLimit,
        toolCalls: state.toolCalls,
        inputTokens: state.inputTokens,
        outputTokens: state.outputTokens,
    };
}
