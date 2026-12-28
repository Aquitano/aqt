import { redirect } from "@tanstack/react-router";

import { getUser } from "./get-user";

/** `beforeLoad` for every page that needs an account. */
export async function requireUser() {
  if (!(await getUser())) throw redirect({ to: "/login" });
}
