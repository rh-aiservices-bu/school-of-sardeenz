# How Sardeenz works

Sardeenz is easiest to understand as a **cannery**. A GPU is a tin, its memory is the room inside,
and models are fish of different sizes. The job is to fill every tin properly and to get each order
to the right fish.

Press play for the whole story in 69 seconds. It is drawn live in your browser and has subtitles
instead of sound.

<div class="sz-film">
<iframe src="../assets/films/cannery/index.html" title="Every Gigabyte: the Sardeenz cannery film" loading="lazy" allowfullscreen></iframe>
</div>

## The story in four steps

<div class="sz-steps" markdown>

1. **[The wasted corner](wasted-memory.md).** One model rarely fills a GPU exactly. The leftover
   memory is too small for the usual tools to hand to anyone else, so it sits empty, and small
   models end up with a whole GPU each.
2. **[Packing by size](packing.md).** Sardeenz keeps its own ledger of GPU memory and places each
   model wherever it fits, next to models of other sizes and kinds.
3. **[One front door](routing.md).** Every request goes to one proxy. It knows where each model
   lives and whether it is awake, and forwards the request there.
4. **[Sleep, park, swap](sleep-and-wake.md).** When there are more models than memory, idle ones
   sleep in ordinary RAM. A request for a sleeping model waits while Sardeenz makes room and
   wakes it.

</div>

## Reading the pictures

The same colours and shapes are used on every page.

| In the picture                                                      | What it stands for                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------- |
| <span class="sz-chip sz-chip--gen">Blue sardine</span>              | A generative model (an LLM), served by vLLM                     |
| <span class="sz-chip sz-chip--emb">Green striped fish</span>        | An embedding model                                              |
| <span class="sz-chip sz-chip--pred">Orange prawn</span>             | A predictive model (scikit-learn, XGBoost…), served by MLServer |
| <span class="sz-chip sz-chip--asleep">Pale fish, eyes closed</span> | A model that is asleep: out of GPU memory, kept in host RAM     |
| <span class="sz-chip">Tray with a ruler</span>                      | One GPU and its memory, 0 to 24 GB                              |
| <span class="sz-chip sz-chip--traffic">Coral pipes</span>           | Inference traffic: your requests and the answers                |
| <span class="sz-chip sz-chip--control">Yellow parts</span>          | Control: decisions Sardeenz makes, never your data              |

[Who is who](glossary.md) maps every room of the cannery to the real component.

??? note "Prefer cubes to fish? The same story as an isometric diagram"

    One cube is one gigabyte. Blue is generative, mint is embedding, amber is predictive, coral is
    memory nobody can use, and violet is Sardeenz.

    <div class="sz-film">
    <iframe src="../assets/films/iso/index.html" title="Twenty-Four Cubes: the Sardeenz isometric film" loading="lazy" allowfullscreen></iframe>
    </div>

!!! info "What the pictures simplify"

    The films and stills are an explanation, not a benchmark. The sizes (22, 12, 8, 4 and 2 GB on
    24 GB GPUs) are chosen to make the arithmetic easy.

    - **Slicing.** Real GPU slicing profiles (NVIDIA MIG) depend on the GPU model and include
      mixed layouts. The pictures only show that slice sizes are fixed in advance.
    - **Mixed kinds on one GPU.** Different engines run side by side on the same worker by
      design. A vLLM model and an MLServer model sharing one physical GPU, as drawn, has not been
      verified on hardware yet.
    - **Memory as a length.** Sardeenz places models using the memory you declare for each one.
      The memory it measures on the GPU is shown to you as telemetry.
    - **Sleep.** Not every engine can sleep. One that cannot is stopped and started again
      instead.

## Want the precise version?

- The [Flow Visualizer](../architecture-visualizer.html) animates the real message exchanges
  between components, step by step.
- The [Architecture Overview](../architecture/overview.md) is the full technical description.

??? abstract "Credits"

    Both films are drawn entirely in code with [Lemo-Opuscar](https://github.com/lemomo-ai/lemo-opuscar)
    (MIT licence); the cannery look follows the Sardeenz logo. Fonts: Big Shoulders Display, Archivo
    and Jost, under the SIL Open Font License 1.1. MIG, Kubernetes and Redis are trademarks of their
    owners and are named only as the technologies being explained. Full credits ship next to each
    film: [cannery](../assets/films/cannery/CREDITS.txt), [isometric](../assets/films/iso/CREDITS.txt).
