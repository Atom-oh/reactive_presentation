import { describe, expect, it } from 'vitest';
import { isCorrection, isTranslation } from '../api/src/caption-checks.js';

// The cases of TTOBAK's translate_validate_test.go and translate_caption_test.go, without its slide terms.
describe('isTranslation', () => {
  it.each([
    ['plain english', '다음 주에 배포합니다.', 'We deploy next week.', 'en', true],
    ['plain korean', 'We deploy next week.', '다음 주에 배포합니다.', 'ko', true],
    ['korean with product names', 'Lambda timeout is set in CDK.', 'Lambda 타임아웃은 CDK에서 설정합니다.', 'ko', true],
    ['latin-only source kept as spoken', 'AWS Lambda', 'AWS Lambda', 'ko', true],
    ['latin-only source kept case-insensitively', 'aws lambda, ok?', 'AWS Lambda OK', 'ko', true],
    ['numbers only', '3, 2, 1', '3, 2, 1', 'ko', true],
    ['here is as speech', '보고서 여기 있습니다.', 'Here is the report.', 'en', true],
    ['english prefix label', '안녕하세요', 'Translation: Hello', 'en', false],
    ['english prefix any case', '안녕하세요', '  translated text: Hello', 'en', false],
    ['korean prefix label', 'Hello', '번역: 안녕하세요', 'ko', false],
    ['korean result label', 'Hello', '번역 결과: 안녕하세요', 'ko', false],
    ['here is the translation', '안녕하세요', 'Here is the translation: Hello', 'en', false],
    ["here's the translated", '안녕하세요', "Here's the translated text: Hello", 'en', false],
    ['json object output', '안녕하세요', '{"current_segment":"Hello"}', 'en', false],
    ['echoed key without braces', '안녕하세요', 'current_segment: Hello', 'en', false],
    ['echoed context key', '안녕하세요', 'Hello (previous_segments ignored)', 'en', false],
    ['korean target left in english', 'We will deploy next week.', 'We will deploy next week.', 'ko', false],
    ['latin source but new latin words', 'AWS Lambda', 'AWS Lambda function', 'ko', false],
    ['korean source not translated to korean target', '배포 OK', 'deploy OK', 'ko', false],
    ['a kept phrase of more than four words', 'we use Amazon EKS with Karpenter', 'we use Amazon EKS with Karpenter', 'ko', false],
    ['english target left in korean', '다음 주에 배포합니다.', '다음 주에 배포합니다.', 'en', false],
    ['english target with a korean name', '김민수 님이 발표합니다.', 'Kim Minsu presents. (민수)', 'en', false],
    ['english target tiny hangul share', '이번 릴리스는 금요일까지 AWS Lambda CDK 배포 확정입니다.', 'This release, including the AWS Lambda CDK deployment, is final by Friday 금.', 'en', true],
    ['output within the length bound, in bytes', 'hi', '가'.repeat(69), 'ko', true],
    ['output beyond the length bound, in bytes', 'hi', '가'.repeat(70), 'ko', false],
    ['plain japanese', '안녕하세요', 'こんにちは', 'ja', true],
    ['plain chinese', '안녕하세요', '大家好', 'zh', true],
    ['japanese han only', '도쿄 본사', '東京本社', 'ja', true],
    ['chinese with latin product names', 'Lambda 함수를 CDK로 배포합니다.', '我们用 CDK 部署 Lambda 函数。', 'zh', true],
    ['japanese with latin product names', 'Lambda 함수를 CDK로 배포합니다.', 'Lambda 関数を CDK でデプロイします。', 'ja', true],
    ['chinese target acronym kept', 'AWS', 'AWS', 'zh', true],
    ['japanese target acronym kept', 'AWS', 'AWS', 'ja', true],
    ['chinese target number kept', '2026', '2026', 'zh', true],
    ['japanese target url kept', 'https://aws.amazon.com', 'https://aws.amazon.com', 'ja', true],
    ['chinese target echoed english', 'We will deploy next week.', 'We will deploy next week.', 'zh', false],
    ['japanese target echoed english', 'We will deploy next week.', 'We will deploy next week.', 'ja', false],
    ['chinese target english from korean source', '다음 주에 배포합니다.', 'We deploy next week.', 'zh', false],
    ['chinese target left in korean', '안녕하세요', '안녕하세요 여러분', 'zh', false],
    ['japanese target left in korean', '안녕하세요', '안녕하세요 여러분', 'ja', false],
    ['chinese target mostly korean with han', '회의 시작', '會議 시작합니다 여러분', 'zh', false],
    ['english target left in chinese', '我们下周部署。', '我们下周部署。', 'en', false],
    ['english target left in japanese', '来週デプロイします。', '来週デプロイします。', 'en', false],
    ['english from chinese', '我们下周部署。', 'We deploy next week.', 'en', true],
  ] as const)('%s', (_, source, output, target, expected) => {
    expect(isTranslation(source, output, target)).toBe(expected);
  });
});

describe('isCorrection', () => {
  const source = '그래서 망블리 환경에서 생성형 AI를 어떻게 쓸지가 고민입니다.';
  const fixed = '그래서 망분리 환경에서 생성형 AI를 어떻게 쓸지가 고민입니다.';
  const en = 'So the cube lit is running on every note in the cluster.';
  const ja = '今日はクラウドの移行について説明します。';
  const zh = '今天我们讨论云迁移的计划和时间安排。';

  it.each([
    [source, fixed, true],
    [source, source, true],
    [source, 'So how to use generative AI is the concern here today.', false],
    [source, '망분리 고민.', false],
    [source, `${fixed} 망분리는 내부망과 외부망을 나누는 규제이며 금융권에서 특히 엄격하게 적용됩니다.`, false],
    [source, '{"current_segment": "x"}', false],
    [en, 'So the kubelet is running on every node in the cluster.', true],
    [en, 'クラスタのすべてのノードで kubelet が動いています、ということです。', false],
    [en, '所以 kubelet 正在集群中的每一个节点上运行着,就是这样的一个情况。', false],
    [ja, ja, true],
    [ja, 'Today I will explain the cloud migration.', false],
    [ja, '今天我来说明一下云迁移的相关内容吧。', false],
    [zh, zh, true],
    [zh, 'Today we discuss the cloud migration plan.', false],
    [zh, '오늘은 클라우드 이전 계획과 일정을 논의합니다.', false],
    ['Bedrock PrivateLink 엔드포인트를 망블리 환경에 붙입니다.', 'Bedrock PrivateLink 엔드포인트를 망분리 환경에 붙입니다.', true],
    // Without TTOBAK's slide terms, Korean may not turn into its Latin spelling.
    ['카펜터로 노드를 늘리고 이케이에스에서 파게이트도 씁니다.', 'Karpenter로 노드를 늘리고 Amazon EKS에서 AWS Fargate도 씁니다.', false],
    ['안녕하세요', '.....', false],
    ['Hello', '.....', false],
    ['2026, 2027', '2026, 2028', true],
  ])('%s to %s is %s', (before, after, expected) => {
    expect(isCorrection(before, after)).toBe(expected);
  });
});
