export function choiceTaskAnswer(task, actor, input) {
  const choice = task?.metadata?.choice
  if (!choice || !actor || actor !== task.agent) throw new Error('Only the assignee can answer this choice task')
  if (choice.answer) return choice.answer
  if (task.status === 'done' || task.status === 'retracted') throw new Error(`Choice task ${task.id} is ${task.status}`)
  if (Number.isInteger(input?.optionIndex) && input.text === undefined) {
    const option = choice.options[input.optionIndex]
    if (option) return { optionIndex: input.optionIndex, text: option.command }
  } else if (input?.optionIndex === undefined && typeof input?.text === 'string' && input.text.trim()) {
    return { text: input.text.trim() }
  }
  throw new Error('Choose an available option or enter an answer')
}
