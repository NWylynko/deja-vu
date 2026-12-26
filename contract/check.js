// Checks that openapi.yaml and the test cases are valid and agree with each other.
// It never contacts a service. README.md describes the format of the cases.
import { readFileSync, readdirSync } from "node:fs";
import { Validator } from "@seriousme/openapi-schema-validator";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const contract = parse(read("openapi.yaml"));
const logins = JSON.parse(read("logins.json"));

const problems = [];
const problem = (where, what) => problems.push(`${where}: ${what}`);

const validity = await new Validator().validate(structuredClone(contract));
if (!validity.valid) problem("openapi.yaml", JSON.stringify(validity.errors, null, 2));

// Responses may gain fields later, so their schemas allow unknown ones. A case may not expect one.
const closed = (schema) => {
  if (Array.isArray(schema)) return schema.map(closed);
  if (schema === null || typeof schema !== "object") return schema;
  const copy = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [key, key === "if" || key === "then" ? value : closed(value)]),
  );
  if (copy.type === "object" && copy.properties) copy.additionalProperties ??= false;
  return copy;
};

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats.default(ajv);
/** For an answer that covers more than its case knows about, so the case may leave out any field. */
const withoutRequired = (schema) => JSON.parse(JSON.stringify(schema, (key, value) => (key === "required" ? undefined : value)));
ajv.addVocabulary(["components"]);
ajv.addSchema({ $id: "contract", components: { schemas: closed(contract.components.schemas) } });
ajv.addSchema({ $id: "partial", components: { schemas: withoutRequired(closed(contract.components.schemas)) } });
const absolute = (schema, id) => JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${id}#/components/`));
const errorsIn = (schema, value, id = "contract") => {
  const check = ajv.compile(absolute(schema, id));
  return check(value) ? [] : check.errors.map((error) => `${error.instancePath || "/"} ${error.message}`);
};
for (const name of Object.keys(contract.components.schemas)) ajv.compile({ $ref: `contract#/components/schemas/${name}` });

const resolve = (part) =>
  part.$ref ? part.$ref.split("/").slice(1).reduce((node, key) => node[key], contract) : part;

function findCall(method, path) {
  for (const [template, methods] of Object.entries(contract.paths)) {
    const names = [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
    const match = path.match(new RegExp(`^${template.replaceAll(/\{\w+\}/g, "([^/]+)")}$`));
    const call = methods[method.toLowerCase()];
    if (match && call) {
      return { call, inPath: Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1])])) };
    }
  }
}

function requestErrors(call, inPath, request) {
  const errors = [];
  const sent = { path: inPath, query: request.query ?? {} };
  const parameters = call.parameters ?? [];
  for (const { name, in: place, required, schema } of parameters) {
    const value = sent[place][name];
    if (value !== undefined) errors.push(...errorsIn(schema, value).map((error) => `${place} ${name}: ${error}`));
    else if (required) errors.push(`${place} ${name} is missing`);
  }
  for (const name of Object.keys(sent.query)) {
    if (!parameters.some((parameter) => parameter.in === "query" && parameter.name === name)) {
      errors.push(`query ${name} is not in the contract`);
    }
  }
  if (request.rawBody !== undefined) errors.push("rawBody is not JSON the contract allows");
  else if (call.requestBody) {
    if (request.body === undefined) errors.push("the body is missing");
    else {
      const { schema } = call.requestBody.content["application/json"];
      errors.push(...errorsIn(schema, request.body).map((error) => `body ${error}`));
    }
  } else if (request.body !== undefined) errors.push("this call takes no body");
  return errors;
}

const placeholder = /^\{\{(\*|\w+)\}\}$/;
const withSampleValues = (body) =>
  JSON.parse(JSON.stringify(body), (_, value) =>
    typeof value === "string" && placeholder.test(value) ? "2026-01-31T09:30:00.000Z" : value,
  );
const placeholdersIn = (value) => {
  if (typeof value === "string") return value.match(placeholder)?.slice(1).filter((name) => name !== "*") ?? [];
  return value && typeof value === "object" ? Object.values(value).flatMap(placeholdersIn) : [];
};

function checkRequest(where, request) {
  const found = findCall(request.method, request.path);
  if (!found) return problem(where, `${request.method} ${request.path} is not in the contract`);
  const { call, inPath } = found;
  const { status, headers = {}, body, partial } = request.expect;

  if (request.login !== undefined && !logins[request.login]) problem(where, `login ${request.login} is not in logins.json`);

  for (const one of [status].flat()) {
    if (!call.responses[one]) problem(where, `status ${one} is not in the contract for this call`);
  }
  if (Array.isArray(status)) {
    if (body || request.expect.headers) problem(where, "a step with several statuses can't expect a body or headers");
  } else if (call.responses[status]) {
    const response = resolve(call.responses[status]);
    const schema = response.content?.["application/json"].schema;
    if (schema && !body) problem(where, `the case must say which body comes with status ${status}`);
    if (!schema && body) problem(where, `status ${status} has no body in the contract`);
    if (schema && body) {
      for (const error of errorsIn(schema, withSampleValues(body), partial && "partial")) problem(where, `expected body ${error}`);
    }
    const defined = response.headers ?? {};
    for (const [name, header] of Object.entries(defined)) {
      // Every answer has Cache-Control, so only the cases about it list it.
      if (headers[name] === undefined && name === "Cache-Control") continue;
      if (headers[name] === undefined) problem(where, `the case must expect the header ${name}`);
      else for (const error of errorsIn(resolve(header).schema, headers[name])) problem(where, `header ${name} ${error}`);
    }
    for (const name of Object.keys(headers)) {
      if (!defined[name]) problem(where, `header ${name} is not in the contract`);
    }
  }

  // 400 means the request breaks the contract; a refused login hides whether it does.
  const errors = requestErrors(call, inPath, request);
  if (status === 400) {
    if (errors.length === 0 && !request.schemaAllows) problem(where, "expects 400, but the contract allows this request");
    if (errors.length > 0 && request.schemaAllows) problem(where, `schemaAllows is wrong: ${errors.join("; ")}`);
  } else {
    if (request.schemaAllows) problem(where, "schemaAllows is only for a step that expects 400");
    if (status !== 401) for (const error of errors) problem(where, `request ${error}`);
  }
}

for (const [path, methods] of Object.entries(contract.paths)) {
  for (const [method, { responses }] of Object.entries(methods)) {
    for (const [status, response] of Object.entries(responses)) {
      if (!resolve(response).headers?.["Cache-Control"]) problem("openapi.yaml", `${method} ${path} ${status} has no Cache-Control header`);
    }
  }
}

const caseFileSchema = JSON.parse(read("case.schema.json"));
const rules = contract["x-service-rules"];
const covered = new Set();
const names = new Set();
const files = readdirSync(new URL("cases/", import.meta.url)).sort();

for (const file of files) {
  const cases = JSON.parse(read(`cases/${file}`));
  const shapeErrors = errorsIn(caseFileSchema, cases);
  if (shapeErrors.length > 0) {
    for (const error of shapeErrors) problem(file, error);
    continue;
  }
  for (const { name, rules: caseRules, steps } of cases) {
    if (names.has(name)) problem(file, `two cases are called "${name}"`);
    names.add(name);
    for (const rule of caseRules) {
      if (!rules[rule]) problem(`${file}, "${name}"`, `rule ${rule} is not in openapi.yaml`);
      covered.add(rule);
    }
    const bound = new Set();
    steps.forEach((step, index) => {
      const where = `${file}, "${name}", step ${index + 1}`;
      for (const request of step.atOnce ?? [step]) {
        checkRequest(where, request);
        // Lists come back in any order, so a runner must already know the values in them.
        const { results, ...rest } = request.expect.body ?? {};
        for (const one of placeholdersIn(rest)) bound.add(one);
        for (const one of placeholdersIn(results)) {
          if (!bound.has(one)) problem(where, `{{${one}}} is used in a list before an earlier answer sets it`);
        }
      }
    });
  }
}

for (const rule of Object.keys(rules)) if (!covered.has(rule)) problem("openapi.yaml", `rule ${rule} has no test case`);
for (const [rule, { "no-case-because": reason }] of Object.entries(contract["x-other-rules"])) {
  if (!reason) problem("openapi.yaml", `rule ${rule} doesn't say why it has no test case`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(`\n${problems.length} problem(s).`);
  process.exit(1);
}
console.log(`${names.size} cases in ${files.length} files agree with openapi.yaml and cover all ${Object.keys(rules).length} service rules.`);
