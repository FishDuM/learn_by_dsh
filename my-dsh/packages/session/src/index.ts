export {
  Session,
  deepFreeze,
  type AssistantMessageEvent,
  type MetadataEvent,
  type ModelMessage,
  type SessionEvent,
  type SessionEventInput,
  type SurfaceReplaceEvent,
  type SurfaceReplacementPayload,
  type SystemMessageEvent,
  type ToolCallRecord,
  type ToolResultEvent,
  type UserMessageEvent,
} from './session.ts'

export {
  SessionHandle,
  SessionLeaseError,
  detectEventVersion,
  migrateSessionRecord,
  migrateV0ToV1,
  migrateV1ToV2,
  type AnyVersionEvent,
  type OpenSessionOptions,
  type SessionEventV0,
  type SessionEventV1,
} from './persistence.ts'

export {
  SessionProjectionRegistry,
  SessionSearchIndex,
  tokenizeText,
  type ProjectionErrorRecord,
  type SearchHit,
  type SearchOptions,
  type SessionProjection,
} from './projections.ts'
