export function threatSkillExamples(skill, reference) {
  if (!skill.includes('references/tool-contract.md') || !skill.includes('`result_v2`') || !skill.includes('`repair_v2`')) {
    throw new Error('业务 Skill 缺少研判、修正类型或工具参考入口')
  }
  if (!/\bnext_pending\s*:\s*true\b/u.test(reference) || !/\bkind\s*:\s*"repair_v2"/u.test(reference)) {
    throw new Error('业务工具参考缺少按队列取证或同案修正的参数')
  }
  const examples = Array.from(reference.matchAll(/^```json\r?\n([\s\S]*?)^```\r?$/gm), ([, body]) => JSON.parse(body))
  const submissions = examples.filter(example => example.outcome?.kind === 'result_v2')
  if (!submissions.some(example => Object.hasOwn(example.outcome.decision ?? {}, 'chain_stage')
    && Array.isArray(example.outcome.decision?.chain_support_refs))) {
    throw new Error('业务工具参考缺少带攻击链证据的提交对象')
  }
  return submissions
}
