import { ArrowLeft, Home, Wrench } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PageHeader } from '@/components/common/PageHeader';
import { Card, CardContent } from '@/components/ui/card';

export function SmartHomeHelpPage() {
  return (
    <div className="min-h-full bg-background">
      <div className="mx-auto max-w-4xl">
        <div className="border-b border-border bg-background px-6 py-4">
          <PageHeader
            title="其他智能家居接入方式"
            subtitle="除品牌 MCP 外，还可以通过 Home Assistant 或自定义 Provider 接入。"
            actions={
              <Link
                to="/capabilities/smart-home"
                className="inline-flex min-h-9 items-center gap-2 rounded-md border border-input px-3 text-sm hover:bg-muted"
              >
                <ArrowLeft size={16} />
                返回智能家居
              </Link>
            }
          />
        </div>

        <div className="space-y-4 p-4 sm:p-6">
          <Card>
            <CardContent className="space-y-3 p-5">
              <div className="flex items-center gap-2">
                <Home className="size-5 text-primary" />
                <h2 className="font-semibold">支持 Home Assistant</h2>
              </div>
              <p className="text-sm leading-6 text-muted-foreground">
                先在 Home Assistant
                中安装对应的品牌集成并确认设备可以正常控制，然后回到 OrbitDesk：
              </p>
              <ol className="list-decimal space-y-1 pl-5 text-sm leading-6 text-muted-foreground">
                <li>进入「能力库 → 智能家居」。</li>
                <li>点击「添加连接」，类型选择 Home Assistant。</li>
                <li>填写 Home Assistant 地址和长期访问令牌。</li>
                <li>保存后点击「同步设备」，再把设备授权给工作区。</li>
              </ol>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-3 p-5">
              <div className="flex items-center gap-2">
                <Wrench className="size-5 text-primary" />
                <h2 className="font-semibold">
                  没有 MCP，也不支持 Home Assistant
                </h2>
              </div>
              <p className="text-sm leading-6 text-muted-foreground">
                这类品牌需要开发对应的 Provider，例如
                MideaProvider、AqaraProvider、 TuyaProvider 或
                MatterProvider。Provider 负责账号登录、设备发现、状态读取、
                控制和能力映射；Dot 仍然只使用统一的智能家居工具。
              </p>
              <p className="text-sm leading-6 text-muted-foreground">
                当前 OrbitDesk 已实现 MockProvider、McpProvider 和
                HomeAssistantProvider， 并为后续品牌 Provider
                保留了统一扩展接口。
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
