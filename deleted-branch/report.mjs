// What action.yml here runs. It fails loudly: no pull request waits for it, and results that were
// never reported go after 30 days anyway.
const {
  INPUT_BRANCH: branch, DEJAVU_URL: service = "https://dejavu.wylynko.dev",
  ACTIONS_ID_TOKEN_REQUEST_URL: loginUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: jobToken,
} = process.env;

async function call(who, url, token, method = "GET") {
  const response = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${who} answered ${response.status}`);
  return response;
}

try {
  if (!branch) throw new Error("there is no branch to report");
  if (!loginUrl) throw new Error("GitHub gave this job no login. Give it `id-token: write`");
  if (!/^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(service)) throw new Error("DEJAVU_URL must start with https://");
  const login = await call("GitHub's login", `${loginUrl}&audience=${encodeURIComponent("https://dejavu.wylynko.dev")}`, jobToken);
  const { value } = await login.json();
  await call("the service", `${service}/v1/branches/${encodeURIComponent(branch)}`, value, "DELETE");
  console.log("Déjà vu: the branch is marked as deleted.");
} catch (error) {
  console.log(`::error::Déjà vu: could not report the deleted branch: ${error.message}`);
  process.exitCode = 1;
}
