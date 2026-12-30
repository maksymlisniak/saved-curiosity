import { beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { useTestDom } from "../../../test/dom";

const openSignIn = mock(() => {});
mock.module("@clerk/react", () => ({ useClerk: () => ({ openSignIn }) }));

const dom = useTestDom();
let SignInRequests: typeof import("./SignInRequests").default;

beforeAll(async () => {
  SignInRequests = (await import("./SignInRequests")).default;
});
beforeEach(() => openSignIn.mockClear());

describe("SignInRequests", () => {
  it("answers a click made before Clerk was ready, once", () => {
    dom.document.documentElement.dataset.signIn = "requested";
    dom.render(<SignInRequests />);
    expect(openSignIn).toHaveBeenCalledTimes(1);
    expect(dom.document.documentElement.dataset.signIn).toBeUndefined();
  });

  it("answers later clicks and stays closed without one", () => {
    dom.render(<SignInRequests />);
    expect(openSignIn).not.toHaveBeenCalled();
    window.dispatchEvent(new window.Event("sign-in-requested"));
    expect(openSignIn).toHaveBeenCalledTimes(1);
  });
});
