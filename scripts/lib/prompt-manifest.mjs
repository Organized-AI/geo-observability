// A LangSmith prompt commit is a serialized LangChain ChatPromptTemplate. These two functions write and
// read the one shape this project uses: a single system message with f-string variables.

const node = (id, kwargs) => ({ lc: 1, type: "constructor", id, kwargs });

export function toManifest(template, variables) {
  return node(["langchain", "prompts", "chat", "ChatPromptTemplate"], {
    input_variables: variables,
    messages: [
      node(["langchain", "prompts", "chat", "SystemMessagePromptTemplate"], {
        prompt: node(["langchain", "prompts", "prompt", "PromptTemplate"], { input_variables: variables, template, template_format: "f-string" }),
      }),
    ],
  });
}

/** The text of the first message of a pulled commit. Throws with a plain reason when the shape is not ours. */
export function templateOf(manifest) {
  const messages = manifest?.kwargs?.messages;
  if (!Array.isArray(messages) || !messages.length) throw new Error("The prompt has no messages.");
  const prompt = messages[0]?.kwargs?.prompt?.kwargs;
  if (typeof prompt?.template !== "string" || !prompt.template.trim()) throw new Error("The prompt's first message has no text.");
  if (prompt.template_format && prompt.template_format !== "f-string") throw new Error(`The prompt uses ${prompt.template_format} variables; this project reads f-string ({name}) only.`);
  return prompt.template;
}
