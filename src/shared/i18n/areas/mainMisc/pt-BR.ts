/**
 * Area "mainMisc": main-process text with no better home: bootstrap, credentials, gcloud, the MySQL driver,
 * the JSON stores and the CLI installer. pt-BR (the reference catalog).
 * Driver and credential messages can reach agents: main keeps a MessageRef next to the message so the broker
 * renders them in AGENT_LOCALE.
 */
export const ptBR = {
  credentialNotFound: 'Credencial não encontrada.',
  sealRecreated:
    'A chave da proteção foi recriada (seal.json removido ou ilegível): a trilha anterior a este momento não pode mais ser verificada.',
  credentialNoPassword: (p: { name: string }) => `A credencial "${p.name}" não tem senha salva.`,
  /** Refusals before connecting: the environment's TLS setting does not allow it. */
  tls: {
    iamNeedsCa:
      'Com Google IAM, o Cais só conecta com TLS verificado pela CA da instância. Abra o ambiente no Cadastro e, em TLS, informe o projeto do Google Cloud e o nome da instância, ou cole a CA do servidor.',
    cloudSqlNeedsIam: 'O certificado automático só funciona com uma credencial Google IAM. Ajuste o TLS do ambiente no Cadastro.',
  },
  /** The automatic certificate could not be fetched. No project or instance in these: agents read them too. */
  cloudSql: {
    unauthenticated:
      'O Google Cloud não aceitou o token da conta ao pedir a CA do servidor. Rode `gcloud auth login` no terminal, ou cole a CA do servidor no ambiente.',
    forbidden:
      'O Google Cloud se recusou a entregar a CA do servidor: a conta pode não ter permissão na instância (papel Cloud SQL Instance User), ou a Admin API do Cloud SQL está desligada no projeto. Você também pode colar a CA do servidor no ambiente.',
    notFound:
      'O Google Cloud não encontrou esse projeto ou instância. Confira os dois nomes no ambiente, ou cole a CA do servidor.',
    noResponse: 'Sem resposta de sqladmin.googleapis.com ao pedir a CA do servidor. Confira a rede e o proxy, ou cole a CA do servidor no ambiente.',
    unusable: 'O Google Cloud não respondeu com um certificado de servidor utilizável. Tente de novo, ou cole a CA do servidor no ambiente.',
    noNames:
      'A CA desta instância é compartilhada, e o Google Cloud não devolveu nenhum nome DNS para conferir o certificado. Cole a CA do servidor no ambiente.',
  },
  /** Friendly rewrites of MySQL errors (the server's own text is kept as `detail` and never translated). */
  driver: {
    unknownHost: (p: { host: string }) => `Host ${p.host} não encontrado.`,
    noTls: 'O servidor, ou algo no caminho até ele, não oferece TLS.',
    refusedBeforeTls: (p: { code: number }) =>
      `A conexão foi recusada antes do TLS (erro ${p.code}). A mensagem não é mostrada: nada tinha sido verificado, então qualquer um no caminho poderia tê-la escrito.`,
    tooManyConnectionsBeforeTls: (p: { code: number }) => `A conexão foi recusada antes do TLS: conexões demais (erro ${p.code}).`,
    hostBlockedBeforeTls: (p: { code: number }) =>
      `A conexão foi recusada antes do TLS: esta máquina está bloqueada após muitas conexões com falha (erro ${p.code}).`,
    hostNotAllowedBeforeTls: (p: { code: number }) => `A conexão foi recusada antes do TLS: esta máquina não tem permissão para conectar (erro ${p.code}).`,
    tlsRequired: 'O servidor só aceita conexões com TLS.',
    tlsInjected: 'Chegaram dados antes de o TLS se estabelecer: algo no caminho até o servidor pode estar interferindo.',
    tlsFailed: 'A conexão TLS com o servidor falhou.',
    certificateName:
      'O certificado do servidor não é para este host. Use como host o nome que está no certificado. Se você confia nesta CA só para este servidor, pode desligar a conferência do nome.',
    certificateNameNoCa:
      'O certificado do servidor não é para este host. Use como host o nome que está no certificado. Não ignore: alguém pode estar interceptando a conexão.',
    certificateInvalid:
      'O certificado do servidor não pôde ser verificado. Ele pode ter sido renovado ou trocado, ou alguém pode estar interceptando a conexão. Confira a CA do servidor no ambiente com uma fonte confiável.',
    certificateNotPublic:
      'O certificado do servidor não pôde ser verificado pelas autoridades públicas. Se o servidor usa uma CA própria, obtenha-a de uma fonte confiável e adicione no Cadastro, no TLS do ambiente. Não ignore: alguém pode estar interceptando a conexão.',
    cloudSqlName:
      'O certificado do servidor não é desta instância do Cloud SQL. Confira o host, o projeto e o nome da instância no ambiente.',
    cloudSqlCertificate:
      'O certificado do servidor não confere com a CA da instância obtida no Google Cloud. O host pode levar a outro servidor, o certificado pode ter acabado de ser renovado, ou alguém pode estar interceptando a conexão.',
    loginMethod: 'O servidor pediu um método de login que o Cais não usa nesta conexão.',
    plainLoginOnly: 'Sem TLS, o Cais só entra com caching_sha2_password e a chave pública do servidor cadastrada.',
    plainPasswordRefused:
      'Usuário ou senha recusados. Sem TLS, o Cais só entra em contas com caching_sha2_password e com a chave pública atual do servidor.',
    noResponse: (p: { host: string; port: number }) => `Sem resposta de ${p.host}:${p.port}. A VPN está ligada?`,
    iamRefused:
      'Login IAM recusado. Confira se o usuário IAM existe na instância e se a conta tem permissão de login no Cloud SQL.',
    passwordRefused: 'Usuário ou senha recusados.',
    readOnly: 'A sessão está em somente leitura.',
    cancelled: 'Query cancelada.',
    lost: 'Conexão perdida.',
    unknown: 'Erro desconhecido',
    autocommitTurnedOn:
      'O comando ligou o autocommit da sessão (por exemplo dentro de uma procedure): o que ele gravou já foi confirmado. O Cais voltou a sessão para Transação.',
    cancelFailed: (p: { message: string }) => `Não foi possível cancelar a query: ${p.message}`,
  },
  gcloud: {
    timeout: 'O gcloud demorou demais para responder.',
    notFound: 'gcloud não encontrado. Instale o Google Cloud SDK ou abra o Cais pelo terminal.',
    /** `detail` is the first line of gcloud's stderr (sanitized), possibly empty. */
    listFailed: (p: { detail: string }) => `Não foi possível listar as contas do gcloud. ${p.detail}`,
    listUnexpected: 'Resposta inesperada do gcloud ao listar as contas.',
    reauth: (p: { account: string }) => `A conta ${p.account} precisa entrar de novo: rode \`gcloud auth login ${p.account}\` no terminal.`,
    tokenFailed: (p: { account: string; detail: string }) => `O gcloud não gerou o token de login da conta ${p.account}. ${p.detail}`,
    noToken: (p: { account: string }) => `O gcloud não devolveu um token para a conta ${p.account}.`,
    accessTokenFailed: (p: { account: string; detail: string }) => `O gcloud não gerou o token de acesso da conta ${p.account}. ${p.detail}`,
  },
  /** The BigQuery driver (REST). Messages can reach agents: the driver keeps a MessageRef next to them. */
  bigquery: {
    noResponse: 'Sem resposta de bigquery.googleapis.com. A VPN está ligada? Confira também o proxy.',
    unexpectedResponse: 'O BigQuery respondeu em um formato que o Cais não reconhece.',
    modeNotSupported: 'O BigQuery só lê nesta versão: a sessão é sempre Somente leitura.',
    refusedType: (p: { type: string }) => `Somente leitura: o BigQuery leu este comando como ${p.type}, e não como consulta (SELECT).`,
    resultExpired: 'O resultado dessa consulta não está mais disponível. Rode a consulta de novo.',
    refusedUnknown: 'Somente leitura: o BigQuery não disse que tipo de comando é este.',
    datasetNotFound: (p: { name: string }) => `O dataset ${p.name} não existe neste projeto, ou a conta não o enxerga.`,
    datasetInvalid: 'Nome de dataset inválido: só letras, números e sublinhado.',
    hintJobUser: 'A conta precisa do papel roles/bigquery.jobUser no projeto.',
    hintDataViewer: 'Para ler as tabelas, a conta precisa de roles/bigquery.dataViewer nos datasets.',
    error: {
      accessDenied: 'O BigQuery negou o acesso. A conta precisa do papel roles/bigquery.jobUser no projeto e de roles/bigquery.dataViewer nos datasets que a consulta lê.',
      unauthenticated: 'O BigQuery não aceitou o token da conta. Rode `gcloud auth login` no terminal e tente de novo.',
      notFound: 'O BigQuery não encontrou o projeto, o dataset ou a tabela. Confira o nome e se a conta enxerga o recurso.',
      invalidQuery: (p: { detail: string }) => `O BigQuery recusou o comando: ${p.detail}`,
      bytesBilledLimitExceeded:
        'A consulta leria mais bytes do que o limite do ambiente permite. O BigQuery não a rodou e nada foi cobrado.',
      quotaExceeded: 'A cota do BigQuery acabou. Espere um pouco ou veja as cotas do projeto no Google Cloud.',
      rateLimitExceeded: 'O BigQuery limitou o ritmo das consultas. Espere um pouco e tente de novo.',
      responseTooLarge: 'O resultado é grande demais para o BigQuery devolver. Peça menos colunas ou menos linhas.',
      backendError: 'O BigQuery falhou do lado dele. Tente de novo em instantes.',
      stopped: 'O BigQuery interrompeu a consulta.',
      timeout: 'A consulta passou do tempo limite e o BigQuery a interrompeu.',
    },
  },
  store: {
    unreadable: (p: { name: string; aside: string }) =>
      `O arquivo ${p.name} estava ilegível e foi guardado em ${p.aside}. O Cais abriu sem esses dados.`,
    agentAccessTampered:
      'O acesso de agentes estava ligado sem ter sido ligado pelo Cais (settings.json alterado ou proteção recriada) e foi desligado. Ligue de novo no painel Agentes, se quiser.',
  },
  cliInstall: {
    targetMissing: 'O arquivo do comando não foi encontrado neste app. Rode a compilação e tente de novo.',
    notOurLink: (p: { path: string }) => `${p.path} já existe e não é um link do Cais.`,
    otherProgram: (p: { path: string }) => `${p.path} já aponta para outro programa.`,
    dirFailed: (p: { dir: string; reason: string }) => `${p.dir}: ${p.reason}`,
    noPermission: 'sem permissão',
    failed: (p: { failures: string }) => `Não foi possível instalar o comando cais. ${p.failures}`,
    alreadyInstalled: (p: { path: string }) => `O comando cais já estava instalado em ${p.path}.`,
    installed: (p: { path: string }) => `Comando cais instalado em ${p.path}.`,
    notOnPath: (p: { dir: string }) => `A pasta ${p.dir} não está no PATH do terminal: adicione-a para usar o comando.`,
  },
  skillInstall: {
    sourceMissing: 'O arquivo da skill que vem com o Cais não foi encontrado ou não é a skill do Cais. Reinstale o Cais ou leia a skill com "cais llm skill".',
    notDirectory: (p: { path: string }) => `${p.path} já existe e não é uma pasta (ou é um link). O Cais não mexeu nela.`,
    notFile: (p: { path: string }) => `${p.path} já existe e não é um arquivo comum (ou é um link). O Cais não mexeu nele.`,
    notOurFile: (p: { path: string }) => `${p.path} já existe e não é a skill do Cais (não é um arquivo nosso). O Cais não mexeu nele.`,
    failed: (p: { path: string; reason: string }) => `Não foi possível instalar a skill em ${p.path}: ${p.reason}.`,
    noPermission: 'sem permissão',
    installed: (p: { path: string }) => `Skill instalada em ${p.path}.`,
    updated: (p: { path: string }) => `Skill atualizada em ${p.path}.`,
    alreadyUpToDate: (p: { path: string }) => `A skill em ${p.path} já está atualizada.`,
  },
};
