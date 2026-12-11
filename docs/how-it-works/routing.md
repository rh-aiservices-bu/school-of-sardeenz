# One front door

**Models move, sleep and wake. The address your application calls never changes.**

## Every request goes to the proxy

Applications talk to one component, the **routing proxy**. They name the model they want in the
request, exactly as they would with any OpenAI-compatible server:

```bash
curl https://<your-sardeenz-address>/openai/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "my-llm", "messages": [{"role": "user", "content": "Hello"}]}'
```

The proxy does one job: find the model and pass the request on.

![The whole cannery. Orders arrive at the dispatch desk on the left, travel along a conveyor past the departures board, and drop through coral pipes to the model they are addressed to on the packing floor.](../assets/how-it-works/factory.webp)

_Orders come in at the top left, pass the desk, and are piped down to the right model._

## The departures board

How does the proxy know where a model is? It reads a **routing map**: a small table, kept in a
shared in-memory store (Valkey, which speaks the Redis protocol), that lists every model, the
worker and port where it runs, and whether it is awake.

![Close-up of the dispatch desk, labelled "routing proxy", and beside it the departures board, labelled "routing map, Redis", listing six models and whether each is awake or asleep.](../assets/how-it-works/dispatch-desk.webp)

_The clerk at the desk never decides anything. They look at the board and send the order on._

Only the control plane writes on the board. The proxy only reads it. That split matters:

- **The proxy stays fast and simple.** When a model is awake, the request goes straight from the
  proxy to the model. The control plane is not involved at all.
- **You can run several proxies.** They keep no state of their own, so adding replicas is safe
  and any of them can take any request.
- **Changes show up immediately.** When the control plane moves, wakes or stops a model, it
  updates the board, and every proxy follows.

## Two families of models, two paths

The proxy speaks two protocols, each under its own path:

| Path         | Protocol                          | Used for                             |
| ------------ | --------------------------------- | ------------------------------------ |
| `/openai/v1` | OpenAI-compatible API             | Language and embedding models (vLLM) |
| `/oip/v2`    | KServe V2 Open Inference Protocol | Predictive models (MLServer)         |

Asking for a model under the wrong family gets a clear "model not found" answer, never a request
sent to an engine that cannot understand it. The full list of endpoints is in the
[API reference](../usage/api-reference.md).

## When the model is awake

Nothing more happens. The answer streams back through the proxy to the caller, token by token for
a language model.

When the board says **asleep**, the proxy does something more interesting. That is the last page.

<div class="sz-next" markdown>
[Next: Sleep, park, swap](sleep-and-wake.md){ .md-button .md-button--primary }
</div>
