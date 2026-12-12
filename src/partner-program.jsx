import { useState } from "react";
import { COMPANY } from "./company-data.js";
import { ArrowDown, ArrowRight, ChatCircleText, CheckCircle, ListChecks, LockKey, Tray } from "./icons.jsx";
import { Illustration } from "./illustration.jsx";
import { siteFromPhrase } from "./origin.js";
import { PaymentArt } from "./partner-payment-art.jsx";
import { PARTNER_STATUSES } from "./partner-model.js";
import { appHref } from "./app-href.js";

export function PartnerHero({ children }) {
  return <div className="partner-hero page-width">
    {children}
    <div className="partner-offer">
      <h1>Заявки на<br /> пригон авто</h1>
      <p>Покупатели ищут на {COMPANY.schemaName} автомобили {siteFromPhrase()}. Получайте их заявки за фиксированную плату или процент со сделки.</p>
      <a href="#partner-terms">Условия партнёрства <ArrowDown size={18} weight="bold" aria-hidden="true" /></a>
    </div>
    <Illustration className="partner-hero-art" src="/partners/route.webp" width={1100} height={786} alt="" fetchPriority="high" />
  </div>;
}

function PaymentPlans({ onRegister }) {
  return <section className="partner-terms page-width" id="partner-terms">
    <h2 className="partner-title">Два варианта оплаты</h2>
    <p className="partner-intro">Выберите удобную схему. Ставку и порядок расчётов согласуем до первой заявки.</p>
    <div className="partner-plans">
      <article>
        <PaymentArt />
        <h3>Оплата за заявку</h3>
        <p>За каждую заявку вы платите фиксированную сумму. Цена не зависит от того, купил ли клиент автомобиль.</p>
      </article>
      <article>
        <PaymentArt commission />
        <h3>Процент со сделки</h3>
        <p>Вы платите комиссию, только если клиент купил автомобиль. Заранее обсудим, от какой суммы считать процент и как подтверждать покупку.</p>
      </article>
    </div>
    <button className="primary" type="button" onClick={onRegister}>Обсудить условия <ArrowRight size={20} aria-hidden="true" /></button>
  </section>;
}

const dealStages = [
  {
    status:"new", icon:Tray, title:"Получаете заявку",
    text:"В кабинете уже есть контакты покупателя, ссылка на авто или параметры для подбора.",
    author:"Алексей, Минск", message:"Сколько будет стоить с доставкой в Минск? Можно проверить батарею до выкупа?",
  },
  {
    status:"in_progress", icon:ChatCircleText, title:"Обсуждаете покупку",
    text:"Связываетесь с клиентом, отправляете расчёт и сохраняете договорённости в заявке.",
    author:"Заметка менеджера", message:"Отправил расчёт. Цена Алексею подходит. Ждём отчёт о состоянии батареи.",
  },
  {
    status:"completed", icon:CheckCircle, title:"Завершаете сделку",
    text:"После выкупа и доставки передаёте автомобиль покупателю и меняете статус в кабинете.",
    author:"Заметка менеджера", message:"Алексей забрал автомобиль в Минске. Передал документы и оба комплекта ключей.",
  },
];

function PartnerDemo() {
  const [stage, setStage] = useState(dealStages[0]);
  return <section className="partner-demo page-width" aria-labelledby="partner-deal-title">
    <h2 className="partner-title" id="partner-deal-title">От заявки до сделки</h2>
    <div className="partner-deal-options" role="group" aria-label="Этапы работы с заявкой">
      {dealStages.map(item => (
        <button key={item.status} type="button" aria-pressed={stage === item}
          aria-controls="partner-deal-preview" onClick={() => setStage(item)}>
          <item.icon size={30} weight="duotone" aria-hidden="true" />
          <span><strong>{item.title}</strong>{item.text}</span>
        </button>
      ))}
    </div>
    <div id="partner-deal-preview" className="partner-deal-preview" data-stage={stage.status}>
      <div className="partner-deal-heading">
        <div><span>Пример заявки</span><h3>Li Auto L7, 2024</h3></div>
        <span className="partner-deal-status">{PARTNER_STATUSES[stage.status]}</span>
      </div>
      <img src={appHref("/partners/crossover.svg")} width="680" height="270" loading="lazy" alt="" />
      <div className="partner-deal-message" aria-live="polite" aria-atomic="true">
        {dealStages.map(item => (
          <div key={item.status} aria-hidden={stage !== item}>
            <span className="visually-hidden">{PARTNER_STATUSES[item.status]}. </span>
            <strong>{item.author}</strong>
            <p>{item.message}</p>
          </div>
        ))}
      </div>
    </div>
  </section>;
}

const steps = [
  { icon:ChatCircleText, title:"Оставьте заявку", text:"Укажите имя и телефон. Мы позвоним, чтобы узнать, откуда вы возите авто и с какими марками работаете." },
  { icon:ListChecks, title:"Согласуйте условия", text:"Обсудим, какие заявки вам подходят, как учитывать повторные обращения и сколько вы будете платить." },
  { icon:LockKey, title:"Войдите в кабинет", text:"Мы передадим вам логин и пароль. Когда появится первая заявка, откройте её и свяжитесь с покупателем." },
];

function GettingStarted() {
  return <section className="partner-start page-width">
    <h2 className="partner-title">Как начать сотрудничество</h2>
    <ol>
      {steps.map(({ icon:Icon, title, text }, index) => <li key={title}>
        <Icon size={48} weight="duotone" aria-hidden="true" />
        <h3>{index + 1}. {title}</h3>
        <p>{text}</p>
      </li>)}
    </ol>
  </section>;
}

const questions = [
  {
    question:"Можно работать только с одной страной?",
    answer:"Укажите, откуда вы возите автомобили и с какими марками работаете. Мы обсудим заявки по вашему направлению.",
  },
  {
    question:"Сколько заявок будем получать?",
    answer:"Количество обращений зависит от спроса на автомобили вашего направления. Обсудим, сколько клиентов ваша команда готова взять в работу. Фиксированный объём заранее не обещаем.",
  },
  {
    question:"Как поступать с повторами и недоступными номерами?",
    answer:"До старта согласуем, какие обращения считаются отдельными заявками и как учитывать повторы. Если до клиента не удалось дозвониться, в кабинете можно поставить статус «Не отвечает».",
  },
  {
    question:"Кто заключает договор с покупателем?",
    answer:`${COMPANY.schemaName} передаёт заявку. Расчёт, договор с клиентом, проверку автомобиля, выкуп, доставку и выдачу организует ваша компания.`,
  },
  {
    question:"Когда появится доступ в кабинет?",
    answer:"После заявки на партнёрство мы свяжемся с вами по телефону. Когда согласуем условия, передадим логин и пароль. Учётная запись покупателя для входа в кабинет партнёра не подойдёт.",
  },
];

export function PartnerProgram({ onRegister, FaqList }) {
  return <>
    <PaymentPlans onRegister={onRegister} />
    <PartnerDemo />
    <GettingStarted />
    <section className="service-faq info-section page-width partner-faq">
      <div className="faq-hero"><h2>Вопросы и ответы</h2></div>
      <FaqList items={questions} />
    </section>
    <section className="partner-invitation page-width">
      <div>
        <h2 className="partner-title">Стать партнёром {COMPANY.schemaName}</h2>
        <p>Оставьте контакты, чтобы обсудить условия для вашей компании.</p>
      </div>
      <button className="primary" type="button" onClick={onRegister}>Оставить заявку <ArrowRight size={20} aria-hidden="true" /></button>
    </section>
  </>;
}
