/** [TDD]-git_types:TEST */
import { describe, expect, it } from "vitest";

import type {
  CredentialHandler,
  CredentialRequest,
  CredentialResponse,
  GitCredentialHandler,
  GitCredentialRequest,
  GitCredentialResponse,
  GitOptions,
  Purpose,
} from "../src/git/types.js";

describe("unit_git_types", () => {
  it("keeps public credential callbacks assignable and rejects invalid type samples", async () => {
    const request: GitCredentialRequest = {
      url: "https://example.invalid/repository.git",
      operation: "read",
      reason: "missing",
      attempt: 1,
      canStore: false,
    };
    const response: GitCredentialResponse = {
      username: "alice",
      password: "fixture-secret",
      storage: "store",
    };
    const handler: GitCredentialHandler = async (
      received: GitCredentialRequest,
    ): Promise<GitCredentialResponse | null> => received.attempt === 1 ? response : null;
    const internalHandler: CredentialHandler = handler;
    const internalRequest: CredentialRequest = request;
    const internalResponse: CredentialResponse | null = await Promise.resolve(
      internalHandler(internalRequest),
    );

    expect(internalResponse).toEqual(response);

    if (false) {
      const invalidStorage: GitCredentialResponse = {
        username: "alice",
        password: "secret",
        // @ts-expect-error storage accepts only the literal "store"
        storage: "vault",
      };
      const invalidPassword: CredentialResponse = {
        username: "alice",
        // @ts-expect-error password is always a string
        password: 123,
      };
      const invalidOperation: CredentialRequest = {
        ...request,
        // @ts-expect-error credential operation is read or write
        operation: "delete",
      };
      // @ts-expect-error Git purpose is local, read, or write
      const invalidPurpose: Purpose = "clone";
      const optionsWithoutIndex: GitOptions = {};
      const optionsWithIndex: GitOptions = { indexFile: "/tmp/ait-docs/index" };
      const invalidIndex: GitOptions = {
        // @ts-expect-error indexFile must be a string path
        indexFile: 123,
      };
      void invalidStorage;
      void invalidPassword;
      void invalidOperation;
      void invalidPurpose;
      void optionsWithoutIndex;
      void optionsWithIndex;
      void invalidIndex;
    }
  });
});
