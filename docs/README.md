---
hide:
  - navigation
  - toc
---

<div class="sz-hero" markdown>
<div markdown>

<p class="sz-hero__kicker">GPU memory, packed like sardines</p>

# Serve more models than fit on your <em>GPUs</em>

Sardeenz packs several models onto each GPU, puts the idle ones to sleep, and wakes them when a
request arrives. Your applications keep calling one endpoint and never see the shuffle.

[Install it](usage/installation.md){ .md-button .md-button--primary }
[See how it works](how-it-works/README.md){ .md-button }

</div>
<div markdown>

![Two GPUs packed full: three language models, an embedding model and a predictive model share 48 GB, and one more model sleeps on a shelf](assets/how-it-works/packing-mixed.webp)

</div>
</div>

## The idea in three lines

- **A GPU is usually wasted in the corners.** A 22 GB model on a 24 GB card leaves 2 GB that
  nothing else can use, and a small model ends up holding a whole card of its own.
- **Sardeenz treats GPU memory as one shelf to pack**, not as cards to hand out. Models of any
  size and kind sit side by side, and the ones nobody is calling sleep in ordinary RAM.
- **A request for a sleeping model simply waits a moment.** Sardeenz holds the connection, makes
  room, wakes the model and answers. The caller sees a slower first reply, never an error.

## Pick your path

<div class="grid" markdown>

<div class="card" markdown>

**[Understand it](how-it-works/README.md)**

A one-minute animated tour, then four short illustrated pages: the wasted corner, packing by
size, one front door, and sleep, park, swap. No Kubernetes knowledge needed.

</div>

<div class="card" markdown>

**[Install it](usage/installation.md)**

One command on OpenShift, then import an engine, add model weights and send your first
request. About 20 minutes end to end.

</div>

<div class="card" markdown>

**[Run it](usage/README.md)**

Deploy and move models, read the metrics, secure the installation, call the APIs, and recover
when something breaks.

</div>

<div class="card" markdown>

**[Watch it move](architecture-visualizer.html)**

The interactive Flow Visualizer animates every exchange between the components: deployment,
the request path, park-and-wake, eviction, moves and failover.

</div>

<div class="card" markdown>

**[Look inside](architecture/README.md)**

The architecture overview, the component specifications and the threat model, for people who
want to know exactly why it behaves the way it does.

</div>

<div class="card" markdown>

**[Build it](development/README.md)**

Set up a development environment, learn the coding standards and the contract workflow, and
contribute.

</div>

</div>

## What you get

| You want to…                    | Sardeenz gives you…                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Offer many models on few GPUs   | Models packed by memory size, with idle ones asleep until someone calls them                                                   |
| Keep your client code unchanged | One OpenAI-compatible endpoint (`/openai/v1`) for language models and one KServe V2 endpoint (`/oip/v2`) for predictive models |
| Mix engines                     | vLLM for generative and embedding models, MLServer for scikit-learn, XGBoost and similar                                       |
| See what is really happening    | A dashboard showing measured GPU memory, model states, updated live                                                            |
| Stay inside Kubernetes rules    | Worker Pods hold the GPUs the normal way; Sardeenz only decides what runs inside them                                          |

## Elsewhere

- [Source repository](https://github.com/rh-aiservices-bu/school-of-sardeenz) and
  [changelog](https://github.com/rh-aiservices-bu/school-of-sardeenz/blob/dev/CHANGELOG.md)
- [Architecture Decision Records](https://github.com/rh-aiservices-bu/school-of-sardeenz/tree/dev/docs/architecture/adrs)
  and [project planning and status](https://github.com/rh-aiservices-bu/school-of-sardeenz/tree/dev/docs/project)
  live in the repository
- [Runner catalog (`runners.yaml`)](https://github.com/rh-aiservices-bu/school-of-sardeenz/blob/dev/runners.yaml)
- Sardeenz v2 is the production-grade successor to the
  [Sardeenz v1 prototype](https://github.com/rh-aiservices-bu/sardeenz)
