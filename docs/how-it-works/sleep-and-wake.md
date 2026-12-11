# Sleep, park, swap

**You can deploy more models than your GPUs can hold. The ones nobody is calling sleep, and wake
when a request arrives.**

## Asleep is not gone

A sleeping model has been moved out of GPU memory into the worker's ordinary memory (host RAM).
Its GPU memory is free for someone else, and waking it is a copy back onto the GPU, far quicker
than loading the model from disk again.

In the pictures, sleeping models lie on the **pantry shelf**, pale and with their eyes closed.

## A request arrives for a sleeping model

Model D is asleep. Both GPUs are full. Someone sends a request for D.

![The departures board shows model D as asleep. In the waiting room next door, the order for D is held at a barrier with a stop sign while a bell rings for the foreman.](../assets/how-it-works/parked-request.webp)

_The order for D is stopped at the barrier. Orders for other models keep flowing past._

The proxy sees "asleep" on the board and does two things:

<div class="sz-steps" markdown>

1. It **parks** the request. The connection stays open and the caller simply waits.
2. It rings the control plane **once**: "wake D". If fifty more requests for D arrive in the
   meantime, they are parked too, and the bell is not rung again.

</div>

## Making room

The control plane checks its ledger. D needs 8 GB and nothing is free, so one model has to step
aside. It picks the one that has gone longest without a request: the **least recently used**.

![The foreman's room, labelled "control plane": two gauges show the memory ledger for each GPU, both at 24 of 24 GB, and three clocks show when models B, C and E were last asked for.](../assets/how-it-works/foreman.webp)

_The control plane's two tools: the memory ledger, and a clock per model showing when it was last
asked for._

Here that is model C. The control plane puts C to sleep, which frees 8 GB on GPU 1…

![A crane lifts model C off GPU 1, leaving an 8 GB gap. The gauge for GPU 1 reads 16 of 24 GB.](../assets/how-it-works/swap-out.webp)

_C leaves the GPU for the shelf._

…and wakes D into the space.

![The crane lowers model D into the gap on GPU 1 while model C now lies asleep on the shelf.](../assets/how-it-works/swap-in.webp)

_D takes its place. The board now reads "D awake, C asleep"._

## The request goes through

As soon as the board says D is awake, the proxy releases every request that was parked for it.

![All orders flow again. Model D is awake on GPU 1, model C is asleep on the shelf, and both GPUs are back at 24 of 24 GB.](../assets/how-it-works/served.webp)

_Both GPUs are full again, with a different set of models awake._

From the caller's side nothing unusual happened. There was no error and no retry: **the first
token just took longer than usual**. If C is called next, the same dance runs the other way.

## Kubernetes saw nothing

Through all of this, no Pod was created, deleted or rescheduled. The worker Pods held the same
GPUs the whole time.

![The cannery with its lid closed. An inspector labelled "Kubernetes" ticks a clipboard reading "GPU × 2, in use".](../assets/how-it-works/kubernetes.webp)

_To Kubernetes: two GPUs, in use. Exactly as before._

That is the whole trick. Kubernetes keeps doing what it is good at, running Pods and handing
them hardware. Sardeenz does the fast, fine-grained work inside them.

## Good to know

- **Parking has limits.** A request waits up to two minutes by default. If the model cannot be
  woken in time, the caller gets a `503` and can retry. The limits are
  [configurable](../usage/operations.md#proxy-saturation-and-parking-rejections).
- **Not every engine can sleep.** A model whose engine has no sleep support is stopped and
  started again instead. That works the same way from the outside, and takes longer.
- **Eviction frees what is needed.** The example swaps one 8 GB model for another. In practice
  the control plane puts as many models to sleep as it takes to fit the incoming one.
- **Every request has an ID.** One `x-request-id` follows a request through every component, so
  a slow wake can be traced in the logs. See [Request IDs](../usage/request-ids.md).

<div class="sz-next" markdown>
[Install Sardeenz](../usage/installation.md){ .md-button .md-button--primary }
[Who is who](glossary.md){ .md-button }
</div>
