import { createRoot } from 'react-dom/client';
import {
  ContextPanelOutlet,
  ProductContextProvider,
  useProductContext,
} from '../../src/components/layout/ContextPanel';
import { KeyboardViewportObserver } from '../../src/hooks/useKeyboardHeight';
import '../../src/styles/globals.css';
import '../../src/styles/product.css';
function Page() {
  const context = useProductContext();
  return (
    <div className="product-shell">
      <KeyboardViewportObserver />
      <button
        onClick={() =>
          context.open({
            key: 'detail',
            title: '详情',
            description: '长内容测试',
            body: (
              <div>
                {Array.from({ length: 30 }, (_, i) => (
                  <p key={i}>详细内容 {i + 1}</p>
                ))}
                <label>
                  编辑说明
                  <input aria-label="编辑说明" />
                </label>
                <button onClick={context.close}>完成</button>
              </div>
            ),
          })
        }
      >
        打开详情
      </button>
      <ContextPanelOutlet />
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <ProductContextProvider>
    <Page />
  </ProductContextProvider>,
);
