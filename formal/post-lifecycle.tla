---------------------------- MODULE post_lifecycle ----------------------------
(*
 * Formal TLA+ specification of tldr-feed's Post analysis lifecycle:
 *   src/db/posts-repo.ts + src/analysis/analysis-queue.ts + ChannelService.syncLatest
 *
 * Verifies safety invariants across all interleavings of:
 *   - concurrent content growth (self-threads, multi-page albums)
 *   - manual re-enqueue, manual stop and auto-follow sweeps
 *   - transient retries with backoff, and holds of posts that are not ready
 *   - worker crashes, lease expiry, stale recovery, and zombie late writes
 *
 * Run with TLC: `tlc -config formal/post-lifecycle.cfg formal/post-lifecycle.tla`
 * Executable mirror (runs exhaustively in CI): `test/unit/formal-lifecycle.test.ts`
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxAttempts,   \* 4 in production (1 initial + 3 transient retries)
  MaxVersions,   \* content growth steps to explore
  MaxTokens      \* state-space bound on monotonic claim tokens

VARIABLES
  status,           \* "new" | "queued" | "running" | "done" | "failed"
  attempts,         \* 0..MaxAttempts
  claimToken,       \* monotonic fencing token (0..MaxTokens)
  contentVersion,   \* 1..MaxVersions (bumped when sync adds text/media)
  analyzedVersion,  \* 0..MaxVersions (version summarized in DB)
  contentChanged,   \* BOOLEAN (posts.content_changed)
  retryPending,     \* BOOLEAN (retry_at > now())
  forceFresh,       \* BOOLEAN (posts.force_fresh)
  leaseExpired,     \* BOOLEAN (claimed_at older than leaseMs)
  workers           \* set of [token |-> 1..MaxTokens, version |-> 1..MaxVersions, live |-> BOOLEAN]

vars == <<status, attempts, claimToken, contentVersion, analyzedVersion,
          contentChanged, retryPending, forceFresh, leaseExpired, workers>>

Statuses == {"new", "queued", "running", "done", "failed"}

Init ==
  /\ status = "new"
  /\ attempts = 0
  /\ claimToken = 0
  /\ contentVersion = 1
  /\ analyzedVersion = 0
  /\ contentChanged = FALSE
  /\ retryPending = FALSE
  /\ forceFresh = FALSE
  /\ leaseExpired = FALSE
  /\ workers = {}

(* Channel sync adds text or media to the stored post (PostsRepo.insertMany). *)
SyncContentGrows ==
  /\ contentVersion < MaxVersions
  /\ contentVersion' = contentVersion + 1
  /\ contentChanged' = TRUE
  /\ UNCHANGED <<status, attempts, claimToken, analyzedVersion, retryPending,
                 forceFresh, leaseExpired, workers>>

(* Auto-follow sweep queues new posts or posts whose content changed (PostsRepo.queueFollowed). *)
QueueFollowed ==
  /\ (status = "new" \/ (contentChanged /\ status \notin {"queued", "running"}))
  /\ status' = "queued"
  /\ attempts' = 0
  /\ retryPending' = FALSE
  /\ forceFresh' = FALSE
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<claimToken, contentVersion, analyzedVersion, contentChanged, workers>>

(* User manually triggers Analyze (PostsRepo.enqueue). *)
ManualEnqueue ==
  /\ (status \notin {"queued", "running"} \/ (status = "queued" /\ retryPending))
  /\ status' = "queued"
  /\ attempts' = 0
  /\ retryPending' = FALSE
  \* Hurrying a held-back retry continues its run, so a redo stays forced.
  /\ forceFresh' = (status = "done" \/ (status = "queued" /\ forceFresh))
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<claimToken, contentVersion, analyzedVersion, contentChanged, workers>>

(* User stops a queued, held-back or running analysis (PostsRepo.stop): it fails, and the
   running worker loses its claim (its writes are fenced by the status). *)
Stop ==
  /\ status \in {"queued", "running"}
  /\ status' = "failed"
  /\ retryPending' = FALSE
  /\ leaseExpired' = FALSE
  /\ workers' = {[w EXCEPT !.live = FALSE] : w \in workers}
  /\ UNCHANGED <<attempts, claimToken, contentVersion, analyzedVersion, contentChanged, forceFresh>>

(* Worker atomically claims a due queued post (PostsRepo.claimNext). *)
ClaimNext ==
  /\ status = "queued"
  /\ ~retryPending
  /\ claimToken < MaxTokens
  /\ attempts < MaxAttempts
  /\ status' = "running"
  /\ attempts' = attempts + 1
  /\ claimToken' = claimToken + 1
  /\ contentChanged' = FALSE
  /\ leaseExpired' = FALSE
  /\ workers' = workers \cup {[token |-> claimToken + 1, version |-> contentVersion, live |-> TRUE]}
  /\ UNCHANGED <<contentVersion, analyzedVersion, retryPending, forceFresh>>

(* Held-back transient retry becomes due. *)
RetryDue ==
  /\ status = "queued"
  /\ retryPending
  /\ retryPending' = FALSE
  /\ UNCHANGED <<status, attempts, claimToken, contentVersion, analyzedVersion,
                 contentChanged, forceFresh, leaseExpired, workers>>

(* Running worker's lease expires (process crashed or stalled past leaseMs). *)
LeaseExpires ==
  /\ status = "running"
  /\ ~leaseExpired
  /\ leaseExpired' = TRUE
  /\ workers' = {[w EXCEPT !.live = FALSE] : w \in workers}
  /\ UNCHANGED <<status, attempts, claimToken, contentVersion, analyzedVersion,
                 contentChanged, retryPending, forceFresh>>

(* Stale recovery requeues expired runs or fails once MaxAttempts are used (PostsRepo.requeueStale). *)
RequeueStale ==
  /\ status = "running"
  /\ leaseExpired
  /\ status' = IF attempts >= MaxAttempts THEN "failed" ELSE "queued"
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<attempts, claimToken, contentVersion, analyzedVersion,
                 contentChanged, retryPending, forceFresh, workers>>

(* Worker finishes analysis and writes result fenced on w.token (PostsRepo.complete). *)
WorkerComplete(w) ==
  /\ w \in workers
  /\ workers' = workers \ {w}
  /\ IF status = "running" /\ w.token = claimToken
     THEN /\ analyzedVersion' = w.version
          /\ retryPending' = FALSE
          /\ leaseExpired' = FALSE
          /\ IF contentChanged
             THEN /\ status' = "queued"
                  /\ attempts' = 0
                  /\ forceFresh' = FALSE
             ELSE /\ status' = "done"
                  /\ UNCHANGED <<attempts, forceFresh>>
     ELSE UNCHANGED <<status, attempts, analyzedVersion, retryPending, forceFresh, leaseExpired>>
  /\ UNCHANGED <<claimToken, contentVersion, contentChanged>>

(* Worker encounters a transient failure with retries remaining (PostsRepo.retryLater). *)
WorkerRetryLater(w) ==
  /\ w \in workers
  /\ workers' = workers \ {w}
  /\ IF status = "running" /\ w.token = claimToken /\ attempts < MaxAttempts
     THEN /\ status' = "queued"
          /\ retryPending' = TRUE
          /\ leaseExpired' = FALSE
     ELSE UNCHANGED <<status, retryPending, leaseExpired>>
  /\ UNCHANGED <<attempts, claimToken, contentVersion, analyzedVersion, contentChanged, forceFresh>>

(* Worker finds the post not ready, such as a live stream (PostsRepo.hold). *)
WorkerHold(w) ==
  /\ w \in workers
  /\ workers' = workers \ {w}
  /\ IF status = "running" /\ w.token = claimToken
     THEN /\ status' = "queued"
          /\ attempts' = 0
          /\ retryPending' = TRUE
          /\ leaseExpired' = FALSE
     ELSE UNCHANGED <<status, attempts, retryPending, leaseExpired>>
  /\ UNCHANGED <<claimToken, contentVersion, analyzedVersion, contentChanged, forceFresh>>

(* Worker encounters a permanent failure or exhausts retries (PostsRepo.fail). *)
WorkerFail(w) ==
  /\ w \in workers
  /\ workers' = workers \ {w}
  /\ IF status = "running" /\ w.token = claimToken
     THEN /\ status' = "failed"
          /\ retryPending' = FALSE
          /\ leaseExpired' = FALSE
     ELSE UNCHANGED <<status, retryPending, leaseExpired>>
  /\ UNCHANGED <<attempts, claimToken, contentVersion, analyzedVersion, contentChanged, forceFresh>>

Next ==
  \/ SyncContentGrows
  \/ QueueFollowed
  \/ ManualEnqueue
  \/ Stop
  \/ ClaimNext
  \/ RetryDue
  \/ LeaseExpires
  \/ RequeueStale
  \/ \E w \in workers : WorkerComplete(w) \/ WorkerRetryLater(w) \/ WorkerHold(w) \/ WorkerFail(w)

Spec == Init /\ [][Next]_vars

(* --- Safety Invariants --- *)

TypeOK ==
  /\ status \in Statuses
  /\ attempts \in 0..MaxAttempts
  /\ claimToken \in 0..MaxTokens
  /\ contentVersion \in 1..MaxVersions
  /\ analyzedVersion \in 0..contentVersion
  /\ contentChanged \in BOOLEAN
  /\ retryPending \in BOOLEAN
  /\ forceFresh \in BOOLEAN
  /\ leaseExpired \in BOOLEAN

(* No worker can ever drive attempts past MaxAttempts. *)
BoundedAttempts == attempts <= MaxAttempts

(* A done post either analyzed the latest content or is flagged for re-analysis. *)
NoLostContentChange ==
  (status = "done") => (analyzedVersion = contentVersion \/ contentChanged)

(* A done post always has at least one completed analysis. *)
DoneHasAnalysis ==
  (status = "done") => (analyzedVersion >= 1)

(* A live worker only exists while its token is the current running claim. *)
LiveWorkerMatchesRunning ==
  \A w \in workers : w.live => (status = "running" /\ w.token = claimToken)

(* No two workers ever share a fencing token. *)
UniqueWorkerTokens ==
  \A w1, w2 \in workers : (w1.token = w2.token) => (w1 = w2)

=============================================================================
