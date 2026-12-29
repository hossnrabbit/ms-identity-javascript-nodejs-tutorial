import { AccessDeniedError } from "../../src/error/AccessDeniedError";
import { InteractionRequiredError } from "../../src/error/InteractionRequiredError";

describe("wrapper errors", () => {
    it("preserves an access denial's code and description", () => {
        expect(AccessDeniedError.createForbiddenAccessError()).toMatchObject({
            errorCode: "403", errorMessage: "Forbidden", message: "403: Forbidden",
        });
    });

    it("keeps the interaction description and suberror distinct", () => {
        expect(new InteractionRequiredError("interaction_required", "Sign in again", "consent_required"))
            .toMatchObject({ errorMessage: "Sign in again", subError: "consent_required",
                message: "interaction_required: Sign in again" });
    });
});
