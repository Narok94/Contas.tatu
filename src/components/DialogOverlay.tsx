import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function DialogOverlay({id,className,titleId,onClose,children}: {
  id?:string; className:string; titleId:string; onClose:()=>void; children:ReactNode;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    const trigger=document.activeElement;
    dialog.showModal();
    return ()=>{
      dialog.close();
      if(trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true});
    };
  },[]);
  return <dialog id={id} ref={ref} className={className} aria-labelledby={titleId}
    onCancel={event=>{event.preventDefault();onClose();}}>{children}</dialog>;
}
