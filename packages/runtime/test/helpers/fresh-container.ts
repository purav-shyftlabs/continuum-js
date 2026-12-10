// The root conftest `container` fixture (tests/conftest.py): reset_container(); get_container();
// yield; reset_container(). Returns a live handle to the fresh global container.
import { afterEach, beforeEach } from "vitest";
import { type Container, getContainer, resetContainer } from "../../src/index.js";

/** A fresh global container for each test, reset again after it. */
export function useFreshContainer(): { readonly current: Container } {
  const handle = { current: null as unknown as Container };
  beforeEach(() => {
    resetContainer();
    handle.current = getContainer();
  });
  afterEach(() => resetContainer());
  return handle;
}
