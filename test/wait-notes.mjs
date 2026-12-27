// Shared examples, not shared scoring logic. The host, both streaming formats
// and the offline evaluator should agree on the same visible assistant text.
export const waits = [
  '稍等。', '明白，稍等一下。', '好的，稍等下。', '请稍等片刻。', '稍候片刻。', '请稍等一会儿。',
  '我来处理。', '我会继续。', '我会继续处理。', '正在处理中，请稍候。', '我正在处理中。',
  '正在处理请稍等一下。', '我正在处理稍等。', '正在处理\n请稍候。', '好的 👍，请稍等一下。',
  '正在处理 请稍等一下。', '请 稍 等。', '明白 👍 正在处理 稍等一下。', '请稍候，我还在处理。', '正在进行中。',
  'One moment, please.', 'Just a moment.', 'Just a moment please.', 'OK. On it.',
  'One moment,\tplease.', 'One moment, please wait.', 'Hold on, please wait a moment.',
  'Hold on, please.', 'Please hold on.', 'Please wait a moment.', 'Ｓｕｒｅ！Ｏｎｅ ｍｏｍｅｎｔ， ｐｌｅａｓｅ．',
  'Please hold on, please wait.', 'Please wait a moment, please hold on.',
  'Im working on it.', 'Im still working on it.',
  'Still working on it.', 'I am still working on it.', "I'm still working on it.", 'I’m still working on it.',
  "I'll continue.", 'I’ll continue.', 'I will continue.', 'OK, one moment, please. Still working on it.',
]

export const updates = [
  '稍等一下，已核对 3 份。', '正在处理中，2 条超时。', '请稍等 5 秒。', '我来处理退款。', '我会继续检查日志。',
  '已恢复。请稍候。', '否', '42', '0', 'No.', 'I.', 'One.', 'Please.', 'OnIt.', 'OneMoment.',
  'Still working on item 2.', 'I’m still working on it. Found 2 errors.', 'I’ll continue with invoice 2.',
  'One moment, please check the logs.', 'Please hold on to these files.', 'One moment left.',
  'One moment, please wait 5 seconds.', '请稍候，我还在处理最后 2 笔。', '正在进行中：核对金额。', 'One\tmoment, please confirm.',
  'IM working on item 2.', 'IM.', 'Please hold on, please wait 2 seconds.', 'Please wait a moment, please check row 3.',
  'IAM working on it.', 'IAM still working on it.',
]
