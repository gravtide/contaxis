import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { Message, TextBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { OwnedAdvance, SurfaceProof } from '../verified-ledger'

export type CapacityTrigger = 'pressure' | 'model-switch' | 'context-overflow'

/** Supplies the exact log events the owning transaction appended since its pinned proof. */
export type AdvanceToken = () => OwnedAdvance | undefined

export interface CompactionPlan {
  readonly trigger: CapacityTrigger
  /** The complete selected region, in current surface order. */
  readonly shadowedSeqs: readonly number[]
  readonly contentGeneration: number
  /** Optional planner identity for the route, logical request and protection inputs. */
  readonly basis?: string
}

export interface EngineInput {
  readonly agent: Agent
  readonly session: Session
  readonly trigger: CapacityTrigger | 'manual'
  readonly sourceCommandId?: CommandId
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly surfaceSeqs: readonly SessionSeq[]
  readonly contentGeneration: number
  /** Complete proof pinned by the owning transaction before this input was built. */
  readonly proof: SurfaceProof
  /** Exact host replay input, including an optional initial system message. */
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolSchema[]
  readonly signal: AbortSignal
}

export interface LocalSummary {
  readonly summary: readonly TextBlock[]
  readonly rawOutput: readonly TextBlock[]
}

export interface EngineAdoption {
  readonly compactionId: CompactionResult['compactionId']
  readonly startSeq: SessionSeq
  readonly summarySeq: SessionSeq
  readonly checkpointSeq: SessionSeq
  readonly endSeq?: SessionSeq
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly sourceCommandId?: CommandId
  readonly durability: 'confirmed' | 'pending'
}

export interface EngineFailure {
  readonly kind: 'not-adopted' | 'unknown' | 'adopted-pending'
  readonly trigger: EngineInput['trigger']
  readonly error: unknown
  readonly adoption?: EngineAdoption
}

export interface EnginePolicy {
  /** A smaller idle range when a live verification obligation prevents the native selection. */
  selectManual?(agent: Agent, signal: AbortSignal): Promise<readonly SessionSeq[] | undefined>
  /** Resolve read-only manual facts while the host holds its maintenance window. */
  prepareManual?(input: EngineInput, advance?: AdvanceToken): Promise<void>
  /** Recheck execution ownership, the pinned proof (across owned advances) and all content protection, synchronously. */
  canCommit(input: EngineInput, verified?: readonly number[], advance?: OwnedAdvance): boolean
  /** Compile locally. An absent result declines the selection. */
  compile(input: EngineInput, advance?: AdvanceToken): LocalSummary | undefined | Promise<LocalSummary | undefined>
  onAdopt?(receipt: EngineAdoption): void
  onFailure?(failure: EngineFailure): void
}
