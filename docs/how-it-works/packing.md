# Packing by size

**Sardeenz does not slice GPUs. It keeps a ledger of their memory and puts each model where it
fits.**

## Kubernetes hands over the GPUs once

Sardeenz runs long-lived **worker** Pods. Each worker asks Kubernetes for its GPUs the normal way
and then keeps them. From that moment Kubernetes sees a busy, healthy Pod and nothing more.

Inside the worker, Sardeenz starts one small process per model, called a **runner**. Starting and
stopping runners is fast and needs no Pod to be scheduled, no image to be pulled and no GPU to be
re-assigned.

## The ledger

The **control plane** is the part of Sardeenz that decides. It keeps a memory ledger for every GPU:
how much there is, and how much each model placed there has claimed. When you deploy a model you
say how much GPU memory it needs, and the control plane looks for a GPU with that much free.

![The packing floor: GPU 0 holds a 22 GB model and a 2 GB model, 24 of 24 GB. GPU 1 holds a 12 GB and an 8 GB model, 20 of 24 GB, with a 4 GB gap.](../assets/how-it-works/packing-by-size.webp)

_The 2 GB model from the previous page now sits in the corner of GPU 0. GPU 1 still has 4 GB
free._

Placing a model takes four questions, asked in this order:

<div class="sz-steps" markdown>

1. **Which engine can serve it?** A language model needs a vLLM runner, a scikit-learn model
   needs an MLServer runner.
2. **Which workers have suitable hardware?** For example, a GPU of the right family.
3. **Which of those have enough free memory in the ledger?**
4. **Which candidate is best?** By default, the one with the most room left.

</div>

If the answer to question 3 is "none", Sardeenz does not give up. It makes room, which is the
subject of [Sleep, park, swap](sleep-and-wake.md).

## Any size, any kind

The last 4 GB on GPU 1 are just right for an embedding model. It goes in, and both GPUs are full.

![Both GPUs at 24 of 24 GB. GPU 0: a 22 GB language model and a 2 GB predictive model. GPU 1: 12 GB and 8 GB language models and a 4 GB embedding model. A sixth model sleeps on a shelf.](../assets/how-it-works/packing-mixed.webp)

_Five models on two GPUs, 48 GB out of 48 GB working. A sixth model, D, is asleep on the shelf to
the right._

Models of different kinds can be neighbours because each runner brings its own engine with it.
An engine is packaged as a single file (an Apptainer SIF image) containing everything it needs,
so two versions of vLLM, or vLLM and MLServer, run next to each other on one worker, and on the
same physical GPU, without sharing any software.

!!! note "Declared memory and measured memory"

    The ledger works with the memory you **declare** for a model (`requiredMemory`). The
    dashboard shows you the memory actually **measured** on the GPU. The two are kept apart on
    purpose: placement stays predictable, and what you see is always real.

## Going denser still

Two optional mechanisms build on the ledger. Both are off unless you turn them on.

- **Co-location.** Language models served by a suitable engine can share one elastic cache pool
  on a GPU, so a model may be placed beyond the simple sum of declared sizes.
- **Automatic rebalancing.** When a shared GPU runs short of memory, Sardeenz can move one model
  to an emptier GPU. It starts the new copy first and retires the old one only when the new one
  is serving, so no request is dropped. See the
  [operator guide](../usage/operations.md#automatic-rebalancing).

<div class="sz-next" markdown>
[Next: One front door](routing.md){ .md-button .md-button--primary }
</div>
