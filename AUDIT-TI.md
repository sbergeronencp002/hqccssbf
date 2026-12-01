# HQC — Durcissement technique (30 novembre 2026)
- Banque de questions et images non modifiées.
- Analyse des données sans exécution dynamique, publications atomiques, conflits refusés, authentifiants limités à la session, limites de taille et fréquence, contrôles CI renforcés.
- Les pages publiques et leurs ressources restent publiquement accessibles : noindex ne constitue pas un contrôle d’accès. Ne pas considérer la plateforme comme homologuée.
- À traiter avec les TI : hébergement institutionnel / dépôt privé, identité Microsoft Entra ID et rôles, séparation des origines, rotation et portée minimale des secrets, protection de branche compatible avec le service de publication, journalisation, limitation distribuée et vérification des droits des ressources.
- Les sauvegardes Git ne sont pas des sauvegardes institutionnelles indépendantes. Prévoir une restauration testée.
- Les 131 questions signalées, les références d'images et P7/P8 nécessitent une validation pédagogique ; aucune correction automatique de contenu n’a été faite.

- Les renommages/suppressions d'images utilisent le même commit atomique que les références; les lectures d'écriture sont liées au SHA du blob.
- Les jetons et secrets doivent être ressaisis dans la session HQC. Le Worker accepte seulement l'origine Pages actuelle et l'interface n'envoie ses secrets qu'au Worker identifié dans les journaux de déploiement.
