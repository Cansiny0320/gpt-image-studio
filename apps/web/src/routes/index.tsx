import { createFileRoute } from '@tanstack/react-router';
import { Studio } from '../components/studio';
export const Route = createFileRoute('/')({
  head: () => ({
    meta: [
      { title: 'GPT Image Studio · 免登录在线生图与图片编辑' },
      {
        name: 'description',
        content:
          '开源 GPT Image 工作台，免登录、无需填写自己的 API Key。支持在线文生图、参考图编辑、流式预览和本地历史。',
      },
      ...(import.meta.env.VITE_SITE_ORIGIN === 'https://image.cansiny.top'
        ? [{ name: 'baidu-site-verification', content: 'codeva-eq1GwrAYv2' }]
        : []),
    ],
    links: [{ rel: 'canonical', href: `${import.meta.env.VITE_SITE_ORIGIN}/` }],
  }),
  component: Studio,
});
