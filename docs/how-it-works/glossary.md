# Who is who

Every room of the cannery is a real part of Sardeenz. This page is the translation table, followed
by the handful of terms the rest of the documentation uses.

![The whole cannery: dispatch desk, departures board, waiting room and foreman's office on the top floor; the packing floor with two GPUs and the pantry shelf below.](../assets/how-it-works/factory.webp)

## The cannery and the real thing

| In the cannery       | Real component          | What it does                                                             | Details                                                       |
| -------------------- | ----------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------- |
| **Dispatch desk**    | Routing proxy           | Receives every inference request and forwards it to the right model      | [One front door](routing.md)                                  |
| **Departures board** | Routing map (in Valkey) | Lists each model, where it runs and whether it is awake                  | [One front door](routing.md)                                  |
| **Waiting room**     | Connection parking      | Holds requests for a sleeping model until it is awake                    | [Sleep, park, swap](sleep-and-wake.md)                        |
| **Foreman**          | Control plane           | Keeps the memory ledger, places models, decides who sleeps and who wakes | [Packing by size](packing.md)                                 |
| **Packing floor**    | GPU memory (VRAM)       | Where awake models live                                                  | [Packing by size](packing.md)                                 |
| **Tray with ruler**  | One GPU                 | A fixed amount of memory, filled model by model                          | [The wasted corner](wasted-memory.md)                         |
| **Pantry shelf**     | Host RAM                | Where sleeping models are kept, ready to come back                       | [Sleep, park, swap](sleep-and-wake.md)                        |
| **Crane**            | Sleep and wake commands | Moves a model between GPU memory and host RAM                            | [Sleep, park, swap](sleep-and-wake.md)                        |
| **Inspector**        | Kubernetes              | Sees worker Pods holding GPUs, and nothing of what happens inside        | [Sleep, park, swap](sleep-and-wake.md#kubernetes-saw-nothing) |
| **Slicing press**    | Fixed GPU slicing (MIG) | The approach Sardeenz replaces                                           | [The wasted corner](wasted-memory.md)                         |

Not drawn in the cannery, but part of every installation: the **admin dashboard** where you deploy
and watch models, the **PostgreSQL** database holding model configurations, and the metrics
exported for **Prometheus**.

## Terms you will meet

Worker
: A long-lived Pod that holds one or more GPUs and runs models on them. Kubernetes schedules
workers; Sardeenz schedules what is inside them.

Runner
: The process that serves one model on a worker. Each runner wraps one engine.

Engine
: The inference software itself: vLLM for language and embedding models, MLServer for
predictive models. Engines are unmodified and know nothing about Sardeenz.

Runner image (SIF)
: An engine packaged as a single file, kept on a volume shared by all workers. You import one
from the [runner catalog](../usage/runner-catalog.md) before deploying a model that needs it.

Model and instance
: A _model_ is what you deploy and what callers name. An _instance_ is one running copy of it.
A model can have several instances to share the load.

Required memory
: The GPU memory you declare for a model. The control plane's ledger and every placement
decision are based on it.

Measured memory
: The GPU memory actually in use, as reported by the GPU itself. This is what the dashboard
shows you.

Sleep and wake
: Moving a model out of GPU memory into host RAM, and back.

Parking
: Holding a request open while its model wakes up.

Eviction
: Putting models to sleep (or stopping them) to free the memory another model needs. The least
recently used model goes first.

Move
: Relocating a running model to another GPU without dropping requests: the new copy starts
first, then the old one is retired.

Routing map
: The shared table that tells every proxy where each model is and what state it is in.

<div class="sz-next" markdown>
[Install Sardeenz](../usage/installation.md){ .md-button .md-button--primary }
[Architecture overview](../architecture/overview.md){ .md-button }
</div>
