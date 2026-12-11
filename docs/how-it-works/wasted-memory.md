# The wasted corner

**The problem Sardeenz exists to solve: GPU memory that is paid for, powered on, and empty.**

## A model never fits exactly

Take one GPU with 24 GB of memory and a language model that needs 22 GB. The model loads, it
works, and 2 GB are left over.

![A 24 GB GPU holding one 22 GB language model, with 2 GB marked empty. A small 2 GB predictive model waits outside.](../assets/how-it-works/wasted-corner.webp)

_Model A takes 22 GB. Model P, a small predictive model, needs exactly the 2 GB that are left, but
it is not allowed in._

Those 2 GB are not broken. Kubernetes hands out GPUs **whole**: one Pod, one GPU. Once model A's
Pod owns the card, nobody else may use any of it.

## Slicing does not help

The usual answer is to slice the GPU into smaller, isolated pieces (on NVIDIA hardware, MIG). The
catch is that slices come in **fixed sizes, chosen in advance**.

![The same GPU with dividers at 6, 12 and 18 GB: four 6 GB slices. The 22 GB model does not fit in any of them.](../assets/how-it-works/slices-4x6.webp)

_Four slices of 6 GB: the 22 GB model fits in none of them._

Two slices of 12 GB do not work either. The only layout that takes a 22 GB model is one slice of
24 GB, which is the whole card again, with the same 2 GB corner.

![One 24 GB slice: the model fits, and the 2 GB corner is still empty.](../assets/how-it-works/slices-1x24.webp)

_One slice of 24 GB: back where we started._

## So the small model gets its own GPU

Model P still has to run somewhere. It gets a second GPU, uses 2 GB of it, and leaves 22 GB idle.

![Two GPUs. The first holds the 22 GB model with 2 GB empty. The second holds only the 2 GB model, with 22 GB marked empty.](../assets/how-it-works/own-gpu.webp)

_Two GPUs in use, 24 GB out of 48 GB doing nothing._

Now multiply this by every team that wants its own fine-tuned model, its own embedding model and a
couple of classifiers that are called a few times a day. Most of the fleet's memory ends up
reserved by models that are idle.

## What would fix it

Three things, and they are the next three pages:

- Put models **wherever they fit**, down to the last gigabyte, whatever their size or kind.
  → [Packing by size](packing.md)
- Give callers **one address**, so that it does not matter where a model lives.
  → [One front door](routing.md)
- Let idle models **step aside** without disappearing. → [Sleep, park, swap](sleep-and-wake.md)

<div class="sz-next" markdown>
[Next: Packing by size](packing.md){ .md-button .md-button--primary }
</div>
