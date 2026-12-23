import json,sys,collections
for f in sys.argv[1:]:
  r=[json.loads(l) for l in open(f)]
  n=lambda k:sum(bool(x.get(k)) for x in r); t=lambda k:sum(x[k] if not isinstance(x[k],list) else len(x[k]) for x in r)
  print(f.split('/')[-1],'n',len(r),'draws',t('draws'),'unkeptDraws',t('unkeptDraws'),'refusals',t('refusals'),'nkSave',t('nkSave'),'nkDisc',t('nkDiscard'),'returned',t('returned'),'| LOST',n('lost'),[x['seed'] for x in r if x['lost']][:5],'killed',n('killedLost'),'onlyShown',n('onlyShown'),'bad',collections.Counter(b for x in r for b in x['bad']),'stuck',n('stuck'),'churn',n('churn'),'frontNoKeep',n('frontNoKeep'))
