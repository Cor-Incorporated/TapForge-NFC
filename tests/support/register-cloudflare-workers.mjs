const stub = new URL("./cloudflare-workers-stub.mjs", import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return { url: stub.href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
