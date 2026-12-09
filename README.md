<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/marca/voither-fina-escuro.svg">
    <img src="docs/marca/voither-fina.svg" alt="Voither" width="240">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/marca/modulos-escuro.svg">
    <img src="docs/marca/modulos.svg" alt="Módulos da Voither: Praticien, Utente, Kalender, Ambiance, Sema, Apotheca, Ward e Polypress" width="420">
  </picture>
</p>

<h1 align="center">LCC · Linguistic Clinical Corpus</h1>

<p align="center">
  <img alt="Em produção" src="https://img.shields.io/badge/status-em%20produ%C3%A7%C3%A3o-3f3f46?style=flat-square">
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers%20%C2%B7%20Agents%20SDK%20%C2%B7%20Workflows-27272a?style=flat-square">
  <img alt="Dados" src="https://img.shields.io/badge/dados-D1%20%C2%B7%20R2%20%C2%B7%20Agent%20Memory-3f3f46?style=flat-square">
  <img alt="Acesso" src="https://img.shields.io/badge/acesso-MCP%20%C2%B7%20RPC-27272a?style=flat-square">
</p>

---

O **LCC** é o serviço de **consulta de referência** da plataforma. Antes de escrever um código de diagnóstico, um nome de medicamento ou uma dose em um documento clínico, um Worker, agente ou assistente pergunta a ele: CID-10, medicamentos registrados na Anvisa, princípios ativos (DCB), posologia, interações, normas de prescrição e de receituário, protocolos clínicos e o acervo linguístico usado na análise da fala.

O problema que ele resolve é específico. Modelos de linguagem escrevem "F32.1" e "sertralina 50 mg" com a mesma fluência com que escrevem um código que não existe ou uma dose acima do máximo. Em documento clínico isso não pode passar. O LCC é a parte do sistema que **não gera**: só confere contra bases oficiais e diz o que achou.

Quatro princípios sustentam o desenho:

1. **Toda resposta é um veredito.** Não existe resposta "provavelmente sim". Há quatro vereditos fechados, e quem chama decide o que fazer com cada um.
2. **O que não está na base não existe.** Se a base não tem o dado, a resposta é `not_found` com o que foi procurado. Não há dado de exemplo nem preenchimento por modelo.
3. **Os agentes de domínio são determinísticos.** Eles respondem direto do banco, sem modelo de linguagem. Modelos entram só nas bordas: para entender uma pergunta em texto livre, para achar menções em um documento e para redigir a resposta a partir do que a base devolveu.
4. **Cada afirmação clínica guarda a sua evidência.** O que foi extraído de uma fonte oficial fica ligado ao documento, à versão, ao trecho literal e à data de captura, e só vale como resolvido depois de revisado e publicado.

## Sumário

- [Na Voither](#na-voither)
- [O que dá para conferir](#o-que-dá-para-conferir)
- [O envelope de veredito](#o-envelope-de-veredito)
- [Arquitetura](#arquitetura)
- [Agentes de domínio](#agentes-de-domínio)
- [Conversa entre agentes](#conversa-entre-agentes)
- [Pergunta em texto livre](#pergunta-em-texto-livre)
- [Conferência de documento](#conferência-de-documento)
- [Conferência de dose](#conferência-de-dose)
- [Modelos](#modelos)
- [Memória por paciente](#memória-por-paciente)
- [Modelo de dados e proveniência](#modelo-de-dados-e-proveniência)
- [Ingestão das fontes oficiais](#ingestão-das-fontes-oficiais)
- [Acervo linguístico](#acervo-linguístico)
- [Pontos de acesso](#pontos-de-acesso)
- [Ligações com a plataforma](#ligações-com-a-plataforma)
- [Segurança e privacidade](#segurança-e-privacidade)
- [Recursos e dados](#recursos-e-dados)
- [Tecnologia](#tecnologia)
- [Comandos](#comandos)
- [Estrutura do repositório](#estrutura-do-repositório)
- [Testes](#testes)
- [Sobre esta cópia pública](#sobre-esta-cópia-pública)
- [Autoria](#autoria)

## Na Voither

A **Voither** é a plataforma. Cada módulo dela tem um nome, um ícone e uma cor. Este repositório (Worker `lcc`) é infraestrutura comum aos módulos.

| | Módulo | Papel | Cor | Código público |
|---|---|---|---|---|
| <img src="docs/marca/praticien.svg" alt="" height="22"> | Voither Praticien | médico | esmeralda `#00764F` | [StagePraticien](https://github.com/myselfgus/StagePraticien) |
| <img src="docs/marca/utente.svg" alt="" height="22"> | Voither Utente | paciente | safira `#3A58C3` | [WorkerPatientAgent](https://github.com/myselfgus/WorkerPatientAgent) |
| <img src="docs/marca/kalender.svg" alt="" height="22"> | Voither Kalender | agenda | água-marinha `#008399` | [StageSchedular](https://github.com/myselfgus/StageSchedular) |
| <img src="docs/marca/ambiance.svg" alt="" height="22"> | Voither Ambiance | consulta | rubi `#AF283D` | [StageAmbiance](https://github.com/myselfgus/StageAmbiance), [WorkerScribeMeetings](https://github.com/myselfgus/WorkerScribeMeetings) |
| <img src="docs/marca/sema.svg" alt="" height="22"> | Voither Sema | linguagem | ametista `#7945AB` | [StageSemiolex](https://github.com/myselfgus/StageSemiolex) |
| <img src="docs/marca/apotheca.svg" alt="" height="22"> | Voither Apotheca | prescrição | topázio `#AB7306` | [apotheca](https://github.com/myselfgus/apotheca) |
| <img src="docs/marca/ward.svg" alt="" height="22"> | Voither Ward | gestão | cornalina `#B64E10` | — |
| <img src="docs/marca/polypress.svg" alt="" height="22"> | Voither Polypress | mídia | turmalina `#A8347F` | [WorkerMultimodalMedia](https://github.com/myselfgus/WorkerMultimodalMedia) |

Infraestrutura comum aos módulos: [WorkerDevelopWorker](https://github.com/myselfgus/WorkerDevelopWorker), [UsersAccessEntrance](https://github.com/myselfgus/UsersAccessEntrance), [TrainingNewTrainees](https://github.com/myselfgus/TrainingNewTrainees), [LinguisticClinicalCorpus](https://github.com/myselfgus/LinguisticClinicalCorpus), [StageRTT](https://github.com/myselfgus/StageRTT), [StageMCP](https://github.com/myselfgus/StageMCP).

### Com quem este serviço conversa

```mermaid
flowchart LR
  n_lcc(["LCC<br/>lcc"])
  n_clinical_terminology_sync["clinical-terminology-sync"]
  n_linguistic_reference["linguistic-reference"]
  n_dr_doctor["Voither Praticien<br/>dr-doctor"]:::praticien
  n_wsk["PatientAgent<br/>wsk"]:::utente
  n_wsm["WSM<br/>wsm"]:::ambiance
  n_lcc -->|"fetch"| n_clinical_terminology_sync
  n_lcc -->|"LinguisticReferenceRPC"| n_linguistic_reference
  n_dr_doctor -->|"LccRPC"| n_lcc
  n_wsk -->|"LccRPC"| n_lcc
  n_wsm -->|"LccRPC"| n_lcc
  classDef praticien stroke:#00764F,stroke-width:2px
  classDef utente stroke:#3A58C3,stroke-width:2px
  classDef ambiance stroke:#AF283D,stroke-width:2px
  style n_lcc stroke-width:4px
```

As setas vêm das ligações de serviço declaradas no `wrangler.jsonc` deste repositório e dos outros repositórios públicos da Voither. O rótulo da seta é o ponto de entrada chamado (`fetch` quando a chamada é HTTP).

## O que dá para conferir

| Domínio | Perguntas que o LCC responde |
|---|---|
| **CID-10** | o código existe? qual a descrição, a categoria e as subcategorias? que códigos combinam com estas palavras? |
| **Medicamento** | o nome comercial tem registro? de que empresa, com quais princípios ativos e apresentações? |
| **Princípio ativo** | está na DCB? quais sais e produtos? está em lista de controle especial? |
| **Posologia** | quais regimes estão registrados? esta dose diária está dentro deles? |
| **Interações e fatos** | o que está registrado para este princípio ativo, sozinho ou em par com outro? contraindicações, advertências, reações |
| **Normas** | que lista de controle e que tipo de receita este princípio ativo ou este produto exige? |
| **Protocolos** | o que os protocolos clínicos (PCDT) preconizam para este CID, condição ou princípio ativo? |
| **Linguística** | léxico, equivalentes entre idiomas, corpus anotado e referenciais usados na análise da fala |
| **Documento** | conferir um texto inteiro: cada código, medicamento e dose citado é verificado |

## O envelope de veredito

Toda consulta, por qualquer porta, devolve o mesmo envelope: `verdict`, `domain`, `query` e, conforme o caso, `value`, `results`, `candidates`, `reason`, `coverage` e `provenance`.

```mermaid
flowchart TD
    Q["Consulta a um domínio"] --> X{"A consulta<br/>executou?"}
    X -- não --> OP["operational_error<br/>com o motivo"]
    X -- sim --> A{"A base tem<br/>registro?"}
    A -- não --> NF["not_found<br/>com o que foi procurado"]
    A -- sim --> B{"É ambíguo?<br/>mais de um candidato plausível"}
    B -- sim --> MR["manual_review_required<br/>com os candidatos"]
    B -- não --> C{"Vem de asserção<br/>já publicada?"}
    C -- não --> MR2["manual_review_required<br/>com o trecho literal da fonte"]
    C -- sim --> OK["resolved<br/>com a evidência"]
```

| Veredito | Significa | O que quem chama deve fazer |
|---|---|---|
| `resolved` | a base tem o dado, sem ambiguidade e publicado | usar |
| `not_found` | a base não tem | não escrever, ou pedir correção |
| `manual_review_required` | há dado, mas ambíguo ou ainda não revisado | levar ao médico, com os candidatos ou o trecho |
| `operational_error` | a consulta não pôde ser feita | tentar de novo; não tratar como "não existe" |

A distinção entre `not_found` e `operational_error` é deliberada. As consultas passam por uma função de guarda que transforma qualquer exceção em `operational_error`, em vez de lançar: quem chama nunca confunde "a base está fora do ar" com "este código não existe".

## Arquitetura

```mermaid
flowchart LR
    subgraph Entradas
        MCP["MCP<br/>ferramentas lcc_*"]
        RPC["LccRPC<br/>Workers da plataforma"]
        HTTP["/health"]
    end

    subgraph LCC["Worker lcc"]
        CO["LccAgent<br/>coordenador, um por paciente"]
        subgraph DOM["Agentes de domínio, determinísticos"]
            CID["CidAgent"]
            MED["MedicamentoAgent"]
            PA["PrincipioAtivoAgent"]
            POS["PosologiaAgent"]
            INT["InteracaoAgent"]
            NOR["NormaAgent"]
            PRO["ProtocoloAgent"]
            LIN["LinguisticAgent"]
        end
        ING[["LccIngestWorkflow"]]
    end

    subgraph Dados
        TERM[("D1<br/>terminologia clínica")]
        LING[("D1<br/>referência linguística")]
        SRC[("R2<br/>fontes oficiais, imutáveis")]
        MEM["Agent Memory<br/>perfil por paciente"]
    end

    GW["AI Gateway<br/>Gemini e Workers AI"]
    GOV["Fontes oficiais<br/>Anvisa e Ministério da Saúde"]

    MCP & RPC --> CO
    MCP & RPC --> DOM
    CO --> DOM
    CO --> GW
    CO --> MEM
    CID & MED & PA & POS & INT & NOR & PRO --> TERM
    LIN --> LING
    ING --> GOV
    ING --> SRC
    ING --> TERM
    ING --> GW
```

Há dois caminhos para uma consulta. O **caminho direto** vai da porta ao agente de domínio e volta, sem modelo nenhum: é o que um Worker usa quando já sabe o que quer conferir. O **caminho pelo coordenador** é para texto livre e documentos inteiros, e usa modelos só para entender a entrada e redigir a saída.

## Agentes de domínio

Cada domínio é um agente do Agents SDK, ou seja, um Durable Object com SQLite próprio. Todos derivam de `DomainAgent`, que dá a eles três coisas:

- um único ponto de entrada, `call(método, argumentos)`, com a lista fechada de métodos que aquele agente aceita;
- **auditoria**: cada consulta fica registrada no SQLite do próprio agente, com horário, método, argumentos, veredito e duração;
- `describe()` e `auditoria()`, para inspecionar o que o agente sabe fazer e o que já respondeu.

| Agente | Métodos | Base |
|---|---|---|
| `CidAgent` | `verificar`, `buscar`, `corroborar` | CID-10 |
| `MedicamentoAgent` | `verificar`, `buscar`, `sync` | registros da Anvisa |
| `PrincipioAtivoAgent` | `verificar`, `lexico` | DCB e léxico unificado |
| `PosologiaAgent` | `obter`, `conferir` | regimes posológicos |
| `InteracaoAgent` | `obter`, `fatos`, `pares` | interações e fatos clínicos |
| `NormaAgent` | `obter`, `produto` | listas de controle e regras de receita |
| `ProtocoloAgent` | `obter` | protocolos clínicos |
| `LinguisticAgent` | `lexico`, `conceito`, `equivalentes`, `referencias`, `frameworks`, `evidencia`, `corpus`, `anotacoes`, `itens`, `fontes`, `cobertura`, `metricas`, `proveniencia`, `artefato` | acervo linguístico |

Existe uma instância compartilhada de cada agente de domínio. O coordenador, ao contrário, tem uma instância por paciente, ou a instância `geral` quando a pergunta não é sobre um paciente.

`CidAgent.corroborar` confere o mesmo código por três caminhos independentes (a consulta direta ao banco, o serviço de sincronização da terminologia e o serviço de referência linguística) e devolve os três resultados lado a lado. Serve para detectar divergência entre as cópias da tabela.

## Conversa entre agentes

Os agentes se chamam por RPC de ator para ator (`getAgentByName`), e é assim que uma consulta composta mantém cada regra no seu dono:

```mermaid
sequenceDiagram
    autonumber
    participant Q as Quem chama
    participant N as NormaAgent
    participant M as MedicamentoAgent
    participant P as PosologiaAgent
    participant C as CidAgent
    participant B as D1

    Note over Q,B: Que receita este produto exige?
    Q->>N: produto(nome comercial)
    N->>M: verificar(nome comercial)
    M->>B: registros do produto
    M-->>N: princípios ativos do produto
    loop cada princípio ativo
        N->>B: lista de controle e regra de receita
    end
    N-->>Q: o pior veredito entre os princípios

    Note over Q,B: Esta dose está certa para este CID?
    Q->>P: conferir(princípio, dose, CID)
    P->>C: verificar(CID)
    C-->>P: existe ou não
    P->>B: regimes do princípio
    P-->>Q: dentro, acima ou abaixo da faixa
```

Duas regras aparecem aqui. Em `NormaAgent.produto`, o veredito do produto é **o pior** entre os de seus princípios ativos: se um deles não tem norma resolvida, o produto inteiro não está resolvido. Em `PosologiaAgent.conferir`, um CID que não confere interrompe a conferência antes de olhar a dose.

## Pergunta em texto livre

`LccAgent.perguntar` aceita uma pergunta escrita como uma pessoa escreveria.

```mermaid
sequenceDiagram
    autonumber
    participant Q as Quem pergunta
    participant L as LccAgent
    participant D as Modelo de decisão
    participant E as Modelo de extração
    participant A as Agente de domínio
    participant M as Agent Memory
    participant R as Modelo de redação

    Q->>L: qual a dose máxima de sertralina?
    L->>D: qual das 12 rotas responde isto?
    D-->>L: rota e confiança
    L->>E: valores citados literalmente
    E-->>L: código, termo, princípio, dose, população
    L->>A: consulta ao domínio da rota
    A-->>L: envelope com veredito
    opt pergunta sobre um paciente
        L->>M: o que já se sabe que ajuda aqui?
        M-->>L: lembranças relevantes
    end
    L->>R: redija usando somente este resultado
    R-->>L: texto
    L-->>Q: resposta, rota, argumentos, resultado e modelos usados
```

- **Rota por escolha fechada.** O modelo de decisão escolhe entre doze rotas descritas em uma frase cada. Se ele falha ou devolve algo fora da lista, a rota é deduzida dos argumentos extraídos.
- **Extração literal.** O modelo de extração é instruído a devolver só o que foi citado, com `null` para o resto.
- **Redação presa ao resultado.** O modelo que redige recebe o JSON do envelope e a instrução de usar somente ele, informar o veredito e nunca completar com conhecimento próprio. A resposta devolve também o envelope cru, para quem quiser conferir o texto contra o dado.

## Conferência de documento

`verificarDocumento` recebe um texto clínico inteiro, como uma nota ou uma prescrição redigida por outro agente, e devolve cada menção com o seu veredito.

```mermaid
flowchart TD
    T["Texto do documento"] --> M["Modelo lista as menções<br/>CID, diagnóstico, medicamento, princípio ativo, posologia"]
    M --> F{"O trecho citado existe<br/>literalmente no texto?"}
    F -- não --> D["Descarta a menção"]
    F -- sim --> L["Mantém"]
    T --> RX["Expressão regular acha todo<br/>código no formato de CID"]
    RX --> L
    L --> V["Cada menção vai ao agente do seu domínio"]
    V --> P{"É posologia?"}
    P -- sim --> PD["Calcula mg/dia e descobre o princípio ativo<br/>pelo nome comercial ou pelo último fármaco citado"]
    PD --> PC["PosologiaAgent.conferir"]
    P -- não --> EN
    PC --> EN["Enriquecimento"]
    EN --> N["Medicamento ou princípio resolvido:<br/>lista de controle e tipo de receita"]
    EN --> C["Medicamento não encontrado:<br/>candidatos por semelhança de nome"]
    N & C --> R["Itens, com veredito e resultado,<br/>e o resumo por veredito"]
```

- **Duas redes para achar menções.** O modelo encontra o que depende de leitura (um diagnóstico por extenso, uma dose em frase). A expressão regular garante que nenhum código no formato de CID escape, mesmo que o modelo falhe por completo.
- **Menção só vale se o trecho existir.** Toda menção vinda do modelo traz o trecho literal, e é descartada se esse trecho não estiver no documento. Isso impede que o modelo "encontre" algo que não foi escrito.
- **Nome errado vira sugestão, não correção.** Para um medicamento não encontrado, o LCC ordena candidatos por distância de edição em relação ao nome escrito e só mantém os parecidos. Os princípios ativos citados no próprio documento ajudam: se o texto diz "vilazodona" e um nome comercial quase certo, os produtos daquele princípio entram como candidatos com limiar menor. Quem decide é quem escreveu o documento.
- **Norma junto com a conferência.** Cada medicamento resolvido volta com a lista de controle e o tipo de receita exigido, para que o documento possa ser emitido no receituário certo.

## Conferência de dose

A posologia registrada vem em texto, como a fonte oficial a escreve: "até 200 mg/dia", "50 a 200 mg uma vez ao dia". `parseDailyMg` extrai dali o número de miligramas por dia quando o texto permite.

```mermaid
flowchart TD
    I["principio, dose_mg_dia, CID e população opcionais"] --> R["Busca os regimes registrados"]
    R --> Z{"Há regimes?"}
    Z -- não --> NF["not_found"]
    Z -- sim --> E["Para cada regime, lê o máximo e a dose inicial em mg/dia"]
    E --> S{"O máximo pôde<br/>ser lido como número?"}
    S -- não --> SM["sem_maximo_estruturado"]
    S -- sim --> CMP{"Compara a dose"}
    CMP --> AC["acima_do_maximo"]
    CMP --> AB["abaixo_da_dose_inicial"]
    CMP --> DF["dentro_da_faixa"]
    SM & AC & AB & DF --> V{"Algum regime pôde ser comparado<br/>e os regimes estão publicados?"}
    V -- sim --> OK["resolved<br/>com a conferência por regime"]
    V -- não --> MR["manual_review_required<br/>conferir o texto literal"]
```

Quando a dose vem em texto livre ("1 comprimido de 50 mg de 12 em 12 horas"), um modelo de extração tipada lê dose, unidade e intervalo, e **a conta de mg/dia é feita no código**, não pelo modelo.

## Modelos

| Papel | Modelo | Onde entra |
|---|---|---|
| Decisão | modelo de decisão do Workers AI | escolher a rota de uma pergunta |
| Extração tipada | modelo de extração do Workers AI | dose, unidade e intervalo de um trecho |
| Leitura e redação | Gemini, pelo AI Gateway com Vertex AI | argumentos da pergunta, menções do documento, redação da resposta, leitura de PCDT na ingestão |
| Reserva | modelo aberto do Workers AI | quando o Gemini falha |

A saída estruturada é sempre validada por esquema zod e gerada com temperatura zero. A cadeia de tentativas é modelo principal, modelo rápido e reserva, e a resposta informa qual modelo respondeu e quais falharam antes. Nenhuma chave de provedor está no código: a credencial é do AI Gateway, alcançado pelo binding do Worker.

## Memória por paciente

Quando a consulta traz o identificador do paciente, o coordenador daquele paciente usa um perfil próprio no Agent Memory. Ele recupera o que for relevante antes de redigir a resposta e guarda a pergunta e a resposta depois. Também há métodos explícitos para lembrar um fato e recordar. Sem identificador de paciente, não há memória: a instância `geral` não guarda nada além do seu histórico de consultas.

## Modelo de dados e proveniência

A base de terminologia clínica tem duas camadas. A **camada herdada** (CID-10, DCB e medicamentos) é mantida por outro serviço, e o LCC só a lê. O **modelo expandido**, criado pelas migrações deste repositório, guarda o que o LCC ingere e é organizado em torno de asserções com evidência.

```mermaid
erDiagram
    SOURCE_DOCUMENTS ||--o{ SOURCE_VERSIONS : "tem versões"
    SOURCE_VERSIONS ||--o{ INGESTION_RUNS : "é carregada por"
    SOURCE_VERSIONS ||--o{ ASSERTION_EVIDENCE : "sustenta"
    ASSERTIONS ||--o{ ASSERTION_EVIDENCE : "tem evidência"
    ASSERTIONS ||--o{ REVIEW_EVENTS : "é revisada em"
    DATA_RELEASES ||--o{ RELEASE_MANIFEST : "publica"
    ASSERTIONS ||--o{ DRUG_DOSING_REGIMENS : "afirma"
    ASSERTIONS ||--o{ DRUG_INTERACTIONS : "afirma"
    ASSERTIONS ||--o{ PRESCRIPTION_RULES : "afirma"
    DRUG_INGREDIENTS ||--o{ DRUG_PRODUCT_INGREDIENTS : "compõe"
    DRUG_PRODUCTS ||--o{ DRUG_PRODUCT_INGREDIENTS : "contém"
    DRUG_PRODUCTS ||--o{ DRUG_REGISTRATIONS : "tem registro"
    DRUG_INGREDIENTS ||--o{ SUBSTANCE_CLASSIFICATIONS : "é classificado em"
    CONTROLLED_LISTS ||--o{ SUBSTANCE_CLASSIFICATIONS : "agrupa"
    CONTROLLED_LISTS ||--o{ PRESCRIPTION_RULES : "determina"

    SOURCE_VERSIONS {
        text id PK
        text source_document_id FK
        text content_hash
        text raw_object_key
        text captured_at
    }
    ASSERTIONS {
        text id PK
        text review_status
    }
    ASSERTION_EVIDENCE {
        text assertion_id FK
        text source_version_id FK
        text quote
        text locator
    }
```

| Migração | Domínio |
|---|---|
| `0001_governance_provenance` | documentos e versões de fonte, execuções de ingestão, asserções, evidências, revisões e publicações |
| `0002_identity` | princípios ativos, sais e bases, produtos, apresentações, nomes alternativos, empresas |
| `0003_regulatory_status` | registros e evidência de mercado |
| `0004_clinical_content` | indicações, regimes posológicos, fatos clínicos, reações adversas, interações |
| `0005_prescription_regulation` | tipos de receita, listas de controle, classificação de substâncias, regras, limites e exigências |
| `0006_terminology_lexicon` | léxico unificado e conflitos de nome |
| `0007_views_fts` | visões do estado vigente e busca textual (FTS5) |

O ciclo de uma asserção é `draft`, `reviewed`, `published`. Uma consulta de conteúdo clínico só devolve `resolved` se **todas** as linhas vierem de asserção publicada. Enquanto isso não acontece, o dado é entregue como `manual_review_required`, sempre com o trecho literal da fonte, para que um médico confira.

## Ingestão das fontes oficiais

`LccIngestWorkflow` é um Workflow durável que traz as fontes oficiais para o modelo expandido. São sete famílias, executadas em sequência, e a falha de uma não interrompe as outras.

```mermaid
flowchart TD
    S["Início<br/>todas as famílias ou as escolhidas"] --> CH{"O modelo expandido<br/>está aplicado?"}
    CH -- não --> AB["Interrompe com erro"]
    CH -- sim --> F["Para cada família"]
    F --> DESC["Descobre o endereço atual<br/>quando a fonte muda de arquivo"]
    DESC --> CAP["Captura<br/>baixa, calcula o SHA-256 e guarda no R2"]
    CAP --> RUN["Abre a execução<br/>ligada à versão da fonte"]
    RUN --> SL["Carga em fatias<br/>cada fatia é um passo com 3 tentativas"]
    SL --> MAIS{"Acabou<br/>o arquivo?"}
    MAIS -- não --> SL
    MAIS -- sim --> FIM["Fecha a execução<br/>com lidos e gravados"]
    FIM --> F
    F --> REL["Relatório por família"]
```

| Família | Fonte | Como é lida | O que alimenta |
|---|---|---|---|
| `identidade` | DCB já presente na camada herdada | paginação no banco | princípios ativos |
| `medicamentos` | dados abertos de medicamentos da Anvisa (CSV) | leitura em fluxo, em fatias | produtos, registros, empresas, composição, nomes comerciais |
| `cmed` | lista de preços máximos (planilha) | leitura em fluxo do arquivo compactado | apresentações |
| `controlados` | Anexo I da Portaria 344/1998, na versão consolidada vigente (PDF) | analisador determinístico | listas de controle, classificação, adendos, tipo de receita |
| `lexico` | o que já foi carregado | consolidação no banco | léxico unificado e busca textual |
| `pcdt` | protocolos clínicos do Ministério da Saúde (PDF) | extração assistida por modelo, com verificação literal | indicações e regimes posológicos |
| `rename` | relação nacional de medicamentos essenciais | correspondência determinística de nome | fato de inclusão na relação |

Garantias da ingestão:

- **Bruto imutável.** Todo arquivo baixado vai para o R2 com o seu hash, antes de qualquer leitura. A base pode ser reconstruída a partir dos arquivos.
- **Só de endereços oficiais.** A captura aceita apenas uma lista fechada de domínios do governo, e confere de novo o domínio final depois de um redirecionamento.
- **Idempotente.** Os identificadores são derivados do conteúdo, e as gravações ignoram o que já existe. Rodar de novo não duplica.
- **Não toca na camada herdada.** A ingestão só grava nas tabelas do modelo expandido. As tabelas de CID-10, DCB e medicamentos são apenas lidas.
- **Arquivos grandes sem estourar memória.** Os leitores de CSV e de planilha trabalham em fluxo. O de planilha lê o arquivo compactado pelo diretório central e descompacta com `DecompressionStream`.
- **Listas de controle sem modelo.** O Anexo I é lido por um analisador escrito para o formato do documento. Nada ali é interpretado por modelo de linguagem.
- **PCDT com verificação literal.** A leitura dos protocolos usa um modelo, mas cada regime posológico só entra se o trecho citado existir no texto do PDF oficial, e cada CID só entra se existir na tabela de CID-10. Tudo entra como `draft`.

O arquivo [`config/sources.json`](config/sources.json) descreve as famílias de fonte conhecidas (órgão, endereço canônico, domínios aceitos, formatos, frequência e tamanho máximo).

## Acervo linguístico

O `LinguisticAgent` dá acesso ao acervo usado na análise da fala, mantido por um serviço de referência linguística. O LCC fala com esse serviço por RPC e lê o banco dele diretamente, só para leitura, nas consultas que o RPC não oferece. O acervo cobre léxico multilíngue organizado por conceito, equivalentes entre idiomas, sentenças de corpus anotado sintaticamente, anotações semânticas, itens de instrumentos psicométricos de domínio público, e passagens e construtos dos referenciais teóricos, com as fontes e a cobertura por dimensão linguística.

## Pontos de acesso

### MCP

`/mcp`, por Streamable HTTP, sem estado. A porta só existe quando a variável `MCP_ENABLED` está ligada. Todas as ferramentas devolvem o envelope de veredito.

| Grupo | Ferramentas |
|---|---|
| Estado | `lcc_status` |
| CID-10 | `lcc_cid_verificar`, `lcc_cid_buscar`, `lcc_cid_corroborar` |
| Medicamento | `lcc_medicamento_verificar`, `lcc_medicamento_buscar`, `lcc_principio_ativo`, `lcc_lexico_terminologico` |
| Posologia e interações | `lcc_posologia`, `lcc_posologia_conferir`, `lcc_interacoes`, `lcc_interacoes_pares`, `lcc_fatos` |
| Normas e protocolos | `lcc_normas_prescricao`, `lcc_normas_produto`, `lcc_protocolos` |
| Linguística | `lcc_linguistica_lexico`, `lcc_linguistica_equivalentes`, `lcc_linguistica_conceito`, `lcc_linguistica_referencias`, `lcc_linguistica_frameworks`, `lcc_linguistica_evidencia`, `lcc_linguistica_corpus`, `lcc_linguistica_anotacoes`, `lcc_linguistica_itens`, `lcc_linguistica_fontes`, `lcc_linguistica_cobertura` |
| Coordenador | `lcc_perguntar`, `lcc_verificar_documento`, `lcc_memoria_lembrar`, `lcc_memoria_recordar` |
| Ingestão | `lcc_ingestao_iniciar`, `lcc_ingestao_status` |

### LccRPC

Entrada por service binding (`entrypoint: "LccRPC"`). Oferece os mesmos domínios como métodos tipados (`cidVerificar`, `medicamentoVerificar`, `principioAtivo`, `posologiaConferir`, `interacoesPares`, `normasProduto`, `protocolosGet` e os demais), mais:

- `verificar({ term, domain })`, um atalho único para os quatro domínios de identidade;
- `agent(domínio, método, argumentos)`, a chamada genérica a qualquer agente de domínio;
- `perguntar`, `verificarDocumento`, `memoriaLembrar` e `memoriaRecordar`, pelo coordenador;
- `ingestaoIniciar` e `ingestaoStatus`;
- `checkTerminology`, `searchTerminology` e `getTerminology`, que mantêm o contrato do serviço de sincronização da terminologia, para quem já o usava.

### HTTP

`GET /health` (e `/status`) devolve as contagens reais das bases, o estado dos serviços integrados, os agentes e os modelos configurados.

## Ligações com a plataforma

| Serviço | Para quê usa o LCC |
|---|---|
| [Scribe Meetings](https://github.com/myselfgus/WorkerScribeMeetings) | conferir códigos, medicamentos e doses dos documentos clínicos antes de entregá-los |
| [Patient Agent](https://github.com/myselfgus/WorkerPatientAgent) | consultar referência ao responder sobre um paciente |
| [Praticien](https://github.com/myselfgus/StagePraticien) | o agente do médico consulta o LCC como ferramenta |

## Segurança e privacidade

- **O Worker não autentica quem chama.** O código não tem login nem conferência de token. Ele pressupõe uma camada de acesso à frente do endereço, e a porta MCP pode ser desligada por configuração. O RPC é alcançável só por service binding.
- **Camada herdada só para leitura.** Nenhuma consulta nem carga do LCC grava nela.
- **Ingestão só de domínios oficiais**, com o arquivo bruto guardado e identificado por hash.
- **Nenhuma chave no código.** Os modelos passam pelo AI Gateway.
- **Sem dado inventado.** O que não está na base volta como não encontrado. Erros de consulta não são confundidos com ausência.
- **Auditoria** de cada consulta no agente que a respondeu.
- **Dado de paciente só na memória por paciente**, e só quando quem chama informa o paciente. As bases de referência não têm dado de paciente.
- **Saída JSON** com `no-store` e `nosniff`.

## Recursos e dados

Onde este Worker guarda dados e o que ele usa da Cloudflare, lido do `wrangler.jsonc`.

```mermaid
flowchart LR
  W(["Worker<br/>lcc"])
  W --- r1[("D1<br/>clinical-terminology")]
  W --- r2[("D1<br/>linguistic-reference")]
  W --- r3[("R2<br/>clinical-terminology-sources")]
  W --- r4{{"Durable Object<br/>LccAgent"}}
  W --- r5{{"Durable Object<br/>CidAgent"}}
  W --- r6{{"Durable Object<br/>MedicamentoAgent"}}
  W --- r7{{"Durable Object<br/>PrincipioAtivoAgent"}}
  W --- r8{{"Durable Object<br/>PosologiaAgent"}}
  W --- r9{{"Durable Object<br/>InteracaoAgent"}}
  W --- r10{{"Durable Object<br/>NormaAgent"}}
  W --- r11{{"Durable Object<br/>ProtocoloAgent"}}
  W --- r12{{"Durable Object<br/>LinguisticAgent"}}
  W --- r13[/"Workflow<br/>clinical-terminology-sync"/]
  W --- r14[/"Workflow<br/>lcc-ingest"/]
  W --- r15["Workers AI"]
  W --- r16["Agent Memory"]
```

| Recurso | Nome | Binding |
|---|---|---|
| D1 | `clinical-terminology` | `TERMINOLOGY` |
| D1 | `clinical-terminology` | `CLINICAL` |
| D1 | `linguistic-reference` | `DB` |
| R2 | `clinical-terminology-sources` | `SOURCES` |
| Durable Object | `LccAgent` | `LccAgent` |
| Durable Object | `CidAgent` | `CidAgent` |
| Durable Object | `MedicamentoAgent` | `MedicamentoAgent` |
| Durable Object | `PrincipioAtivoAgent` | `PrincipioAtivoAgent` |
| Durable Object | `PosologiaAgent` | `PosologiaAgent` |
| Durable Object | `InteracaoAgent` | `InteracaoAgent` |
| Durable Object | `NormaAgent` | `NormaAgent` |
| Durable Object | `ProtocoloAgent` | `ProtocoloAgent` |
| Durable Object | `LinguisticAgent` | `LinguisticAgent` |
| Workflow | `clinical-terminology-sync` | `TERMINOLOGY_SYNC` |
| Workflow | `lcc-ingest` | `INGEST` |
| Workers AI | — | — |
| Agent Memory | — | — |

## Tecnologia

| Camada | Uso |
|---|---|
| Cloudflare Workers | MCP, RPC e saúde |
| Agents SDK e Durable Objects com SQLite | coordenador e agentes de domínio, com auditoria |
| Workflows | ingestão durável das fontes oficiais |
| D1 | terminologia clínica (com FTS5) e referência linguística |
| R2 | arquivos brutos das fontes oficiais |
| Agent Memory | memória por paciente |
| AI Gateway com Vertex AI | Gemini para leitura e redação |
| Workers AI | decisão de rota, extração tipada e modelo reserva |
| AI SDK e zod | saída estruturada validada |
| unpdf | texto dos PDFs oficiais |

## Comandos

| Comando | O que roda |
|---|---|
| `npm run dev` | `wrangler dev` |
| `npm run check` | `tsc --noEmit` |
| `npm run test` | `vitest run` |
| `npm run types` | `wrangler types` |
| `npm run deploy` | `wrangler deploy` |

Nesta cópia, os endereços e identificadores do `wrangler.jsonc` são exemplos. Para publicar, é preciso trocar pelos da própria conta Cloudflare.

## Estrutura do repositório

```
src/
  index.ts              entrada do Worker: /mcp, /health e rotas dos agentes
  mcp.ts                ferramentas lcc_*
  rpc.ts                LccRPC e estado do serviço
  agents/
    coordinator.ts      LccAgent: pergunta livre, conferência de documento, memória
    domain.ts           DomainAgent e os oito agentes de domínio
  domains/
    clinical.ts         consultas à terminologia clínica e decisão do veredito
    linguistic.ts       consultas ao acervo linguístico
  ingest/
    workflow.ts         LccIngestWorkflow
    store.ts            captura no R2 e escrita idempotente
    readers.ts          leitores em fluxo de CSV e planilha
    medicamentos.ts · cmed.ts · controlados.ts · pcdt.ts · identity.ts
  lib/
    core.ts             normalização, envelope de veredito e acesso ao D1
    model.ts            cadeia de modelos e saída estruturada
    candidatos.ts       candidatos por semelhança de nome
    tracing.ts          registro de chamadas de agente e de modelo
config/sources.json     famílias de fonte
migrations/             modelo expandido da terminologia clínica
test/                   testes
```

## Testes

`npm test` roda os testes com Vitest. Eles cobrem as partes determinísticas, que são as que não podem errar: a normalização de códigos CID-10 e de termos, a separação entre sal e base de um princípio ativo, a leitura de mg/dia em texto de posologia, o analisador do Anexo I da Portaria 344 (cabeçalho do ato, listas, itens, adendos e tipo de receita), a leitura de apresentações da lista de preços, o leitor de CSV com aspas e quebras de linha dentro do campo, e a ordenação de candidatos por semelhança de nome.

## Sobre esta cópia pública

- **Estado do código:** igual ao da fonte em 24/11/2026 (commit `9519996` da fonte).
- **O que muda em relação à fonte:** 3 arquivos, em que endereços e identificadores de implantação foram trocados por exemplos. Os outros arquivos de código são idênticos, um a um.
- **O que não vem:** as notas internas de desenvolvimento e o histórico de commits, que ficam na fonte.
- **Uso:** público para leitura; todos os direitos reservados. Veja [LICENSE](LICENSE).

## Autoria

Criado e mantido por **Gustavo Mendes e Silva** (IREAJE). Contato: doctor@drgustavomendes.com.
